// Box3D as the Kiln extern handler for `device Physics` (kiln/examples/physics/cubes-physics.kiln).
// Built by build-kiln.sh into box3d-kiln.wasm. That module imports Kiln's memory (env.memory) and keeps
// all of its own data, stack and heap at or above KILN_BASE, so both modules share one linear memory:
// sync() writes poses straight into Kiln's columns, a C loop with no JS in between.
//
// Exports named after the device's ports (box ground impulse step sync) are wired to the Kiln module's
// "Physics" imports by the host (kiln/src/physics.ts). kiln_* exports are for the host only.
// Every piece of state lives in linear memory above KILN_BASE (C statics plus the malloc heap), and the
// stack pointer is back at its start between calls, so [KILN_BASE, kiln_heap_top()) is the whole world.
#include "box3d/box3d.h"
#include "physics_world.h" // zero_scratch clears the world's stack allocator and arenas after a step
#include <emscripten/stack.h>
#include <math.h>
#include <unistd.h>
#include <float.h>
#include <stdlib.h>
#include <string.h>

#define EXPORT( name ) __attribute__( ( export_name( name ), used ) )
#define MAX_BODIES 65536

static int g_live;
static b3WorldId g_world;
static int g_hasGround;
static b3BodyId g_ground;
static float g_groundY;
static int g_n; // bodies created; ids are 1..g_n (0 means "no body" in Kiln's Body column)
static b3BodyId g_bodies[MAX_BODIES];
// Kiln column addresses, set once by kiln_bind: Pos.x (then .y .z), Rot.angle (then .axis.x .y .z), Body
static float* g_pos;
static float* g_rot;
static int* g_body;
static int g_stride; // floats from one column to the next (Kiln's MAX-ENTITIES)
static struct Ext* g_ext; // shapes, removal, queries, joints, movers: kiln_ext below; null for box-only programs

// Memory Box3D gives back is zeroed: freed heap blocks (zero_free) and, after each step, the part of its scratch
// allocators the step used (zero_scratch). The world then holds zeros wherever nothing lives, so a snapshot (only
// nonzero blocks are stored, kiln/src/physics.ts) carries the live state and not stale copies of dead data: about
// half the bytes at 1k-5k bodies. The allocation calls are the ones Box3D makes without a hook (aligned_alloc), so
// the heap's layout is unchanged; the simulation is too (nothing reads memory it hasn't written), only the bytes
// of dead memory change.
static void* zero_alloc( size_t size, int alignment )
{
	return aligned_alloc( (size_t)alignment, size );
}
// explicit_bzero: a memset right before free is a dead store the compiler would remove
static void zero_free( void* mem, size_t size )
{
	explicit_bzero( mem, size );
	free( mem );
}
static void zero_scratch( void )
{
	b3World* w = b3GetWorldFromId( g_world );
	// maxAllocation is the stack's high-water mark; reset per step it says what this step used. Box3D grows the
	// stack when it exceeds the capacity, which happens on the same steps, to the same size, as with an
	// all-time mark: the capacity is always at least every earlier mark
	int used = w->stack.maxAllocation < w->stack.capacity ? w->stack.maxAllocation : w->stack.capacity;
	memset( w->stack.memory, 0, (size_t)used );
	w->stack.maxAllocation = 0;
	for ( int i = 0; i < w->taskContexts.count; ++i )
	{
		b3Arena* a = &w->taskContexts.data[i].arena;
		int peak = a->shared->peakDemand < a->capacity ? a->shared->peakDemand : a->capacity;
		memset( a->memory, 0, (size_t)peak );
	}
}
static void kiln_free_zeroed( void* mem, size_t size )
{
	explicit_bzero( mem, size );
	free( mem );
}

static void world( void )
{
	if ( g_live )
		return;
	b3SetAllocator( zero_alloc, zero_free );
	b3WorldDef wd = b3DefaultWorldDef();
	wd.gravity = (b3Vec3){ 0.0f, -9.81f, 0.0f };
	wd.workerCount = 1;
	g_world = b3CreateWorld( &wd );
	g_live = 1;
}

static b3ShapeDef shape( float density )
{
	b3ShapeDef sd = b3DefaultShapeDef();
	sd.density = density;
	sd.baseMaterial.friction = 0.6f;
	sd.baseMaterial.restitution = 0.0f;
	return sd;
}

static int ext_body( b3BodyType type, float x, float y, float z, b3Quat q, float density, const b3HullData* hull,
					 const b3Sphere* sphere, const b3Capsule* capsule, const b3MeshData* mesh );
static int ext_live( int entity, int id );

// tuning knobs for headless experiments (scripts/bench-physics.ts); the defaults are Box3D's own
static int g_substeps = 4;
static float g_sleep = -1.0f; // < 0: keep b3DefaultBodyDef's sleep threshold
EXPORT( "kiln_set_substeps" ) void kiln_set_substeps( int n ) { g_substeps = n < 1 ? 1 : n; }
EXPORT( "kiln_set_sleep_threshold" ) void kiln_set_sleep_threshold( float v ) { g_sleep = v; } // m/s, for bodies made after this

// box ( Pos v3 f32 -- i32 ): a dynamic box at (x, y, z) with half extents (hx, hy, hz); returns its id, or 0 when full
EXPORT( "box" ) int phys_box( float x, float y, float z, float hx, float hy, float hz, float density )
{
	world();
	if ( g_ext )
	{
		b3BoxHull hull = b3MakeBoxHull( hx, hy, hz );
		return ext_body( b3_dynamicBody, x, y, z, b3Quat_identity, density, &hull.base, 0, 0, 0 );
	}
	if ( g_n >= MAX_BODIES )
		return 0;
	b3BodyDef bd = b3DefaultBodyDef();
	bd.type = b3_dynamicBody;
	bd.position = (b3Pos){ x, y, z };
	if ( g_sleep >= 0.0f )
		bd.sleepThreshold = g_sleep;
	b3BodyId id = b3CreateBody( g_world, &bd );
	b3ShapeDef sd = shape( density );
	b3BoxHull hull = b3MakeBoxHull( hx, hy, hz );
	b3CreateHullShape( id, &sd, &hull.base );
	g_bodies[g_n++] = id;
	return g_n;
}

// ground ( f32 -- ): a static 400 x 400 m slab whose top is at y. Idempotent, so a tick can call it every time.
EXPORT( "ground" ) void phys_ground( float y )
{
	world();
	if ( g_hasGround && g_groundY == y )
		return;
	if ( g_hasGround )
		b3DestroyBody( g_ground );
	b3BodyDef gd = b3DefaultBodyDef();
	gd.position = (b3Pos){ 0.0f, y - 0.5f, 0.0f };
	g_ground = b3CreateBody( g_world, &gd );
	b3ShapeDef sd = shape( 1.0f );
	b3BoxHull hull = b3MakeBoxHull( 200.0f, 0.5f, 200.0f );
	b3CreateHullShape( g_ground, &sd, &hull.base );
	g_hasGround = 1;
	g_groundY = y;
}

// impulse ( i32 v3 -- ): a linear impulse at the body's centre (N s); wakes it. Unknown ids are ignored.
EXPORT( "impulse" ) void phys_impulse( int id, float x, float y, float z )
{
	if ( id < 1 || id > g_n )
		return;
	b3Body_ApplyLinearImpulseToCenter( g_bodies[id - 1], (b3Vec3){ x, y, z }, true );
}

// step ( -- ): one 60 Hz tick, 4 sub-steps (the bake-off settings)
static void sweep( void );
static void kiln_last_n( int n );
static void collect_contacts( void );
EXPORT( "step" ) void phys_step( void )
{
	world();
	if ( g_ext )
		sweep();
	b3World_Step( g_world, 1.0f / 60.0f, g_substeps );
	zero_scratch();
	if ( g_ext )
		collect_contacts();
}

// sync ( i32 -- ): for entities 0..n with a body, write its pose into Pos and Rot. The quaternion becomes
// the angle + unit axis the cube renderer already draws: angle 2 atan2(|v|, w), axis v / |v| (+y when |v| is ~0).
EXPORT( "sync" ) void phys_sync( int n )
{
	if ( !g_body )
		return;
	if ( g_ext )
		kiln_last_n( n );
	int s = g_stride;
	for ( int i = 0; i < n; i++ )
	{
		int id = g_body[i];
		if ( id < 1 || id > g_n )
			continue;
		if ( g_ext && !ext_live( i, id ) )
			continue;
		b3WorldTransform t = b3Body_GetTransform( g_bodies[id - 1] );
		g_pos[i] = t.p.x;
		g_pos[s + i] = t.p.y;
		g_pos[2 * s + i] = t.p.z;
		b3Vec3 v = t.q.v;
		float k = sqrtf( v.x * v.x + v.y * v.y + v.z * v.z );
		g_rot[i] = 2.0f * atan2f( k, t.q.s );
		if ( k < 1e-6f )
		{
			g_rot[s + i] = 0.0f;
			g_rot[2 * s + i] = 1.0f;
			g_rot[3 * s + i] = 0.0f;
		}
		else
		{
			g_rot[s + i] = v.x / k;
			g_rot[2 * s + i] = v.y / k;
			g_rot[3 * s + i] = v.z / k;
		}
	}
}

// ---- host only ----
EXPORT( "kiln_bind" ) void kiln_bind( float* pos, float* rot, int* body, int stride )
{
	g_pos = pos;
	g_rot = rot;
	g_body = body;
	g_stride = stride;
}
EXPORT( "kiln_base" ) int kiln_base( void )
{
	return KILN_BASE;
}
EXPORT( "kiln_heap_top" ) int kiln_heap_top( void )
{
	return (int)(uintptr_t)sbrk( 0 );
}
EXPORT( "kiln_stack" ) int kiln_stack( void )
{
	return (int)emscripten_stack_get_current();
}
// the stack's low end: [kiln_stack_end, kiln_stack) is dead between calls and left out of snapshots
EXPORT( "kiln_stack_end" ) int kiln_stack_end( void )
{
	return (int)emscripten_stack_get_end();
}
// out[k] = 1 when block k of [at, at + len) (blocks of `block` bytes, a multiple of 8) holds a nonzero byte: the
// snapshot's block map, at memory speed (an OR over 8-byte words vectorizes). The host passes the dead stack as out.
EXPORT( "kiln_nonzero" ) void kiln_nonzero( const unsigned char* at, int len, int block, unsigned char* out )
{
	for ( int i = 0, k = 0; i < len; i += block, ++k )
	{
		int n = len - i < block ? len - i : block;
		const unsigned char* b = at + i;
		uint64_t acc = 0;
		for ( int j = 0; j + 8 <= n; j += 8 )
		{
			uint64_t w;
			memcpy( &w, b + j, 8 );
			acc |= w;
		}
		for ( int j = n & ~7; j < n; ++j )
			acc |= b[j];
		out[k] = acc != 0;
	}
}
EXPORT( "kiln_bodies" ) int kiln_bodies( void )
{
	return g_n;
}
// bodies whose |v| < 0.1 m/s and |w| < 0.1 rad/s (the bake-off's "resting")
// awake bodies: Box3D only skips bodies whose whole island is asleep
EXPORT( "kiln_awake" ) int kiln_awake( void )
{
	int c = 0;
	for ( int i = 0; i < g_n; i++ )
		c += !B3_IS_NULL( g_bodies[i] ) && b3Body_IsAwake( g_bodies[i] ) ? 1 : 0;
	return c;
}

EXPORT( "kiln_resting" ) int kiln_resting( void )
{
	int c = 0;
	for ( int i = 0; i < g_n; i++ )
	{
		if ( B3_IS_NULL( g_bodies[i] ) )
			continue;
		b3Vec3 v = b3Body_GetLinearVelocity( g_bodies[i] ), a = b3Body_GetAngularVelocity( g_bodies[i] );
		if ( v.x * v.x + v.y * v.y + v.z * v.z < 0.01f && a.x * a.x + a.y * a.y + a.z * a.z < 0.01f )
			c++;
	}
	return c;
}

// ---- extended ports: shapes, removal, queries, joints, character movers ----
// Their state is one struct on Box3D's heap, made by kiln_ext() when the host links a program that imports any
// port beyond box ground impulse step sync. A box-only program never makes it, so its world is byte for byte
// what it was before these ports existed. Every query is order-independent: ties go to the lowest id.
#define MAX_JOINTS 16384
#define MAX_MOVERS 64
#define MOVER_PLANES 8
#define MOVER_BIT 2ull // the shape category of movers' capsules; every other Kiln shape has the default (all bits)
#define MAX_CONTACTS 4096 // contact events kept per step; more are dropped (after sorting, so the kept ones are the lowest)
#define MAX_GRAVES 1024
#define MAX_POINTS 16384 // points queued by point() for the next hull or fixed-mesh
#define MAX_MESHES 256	 // live mesh colliders (their mesh data must outlive the shape)	  // bodies removed since the last step, whose end-touch events name destroyed shapes

typedef struct Contact
{
	int kind; // 0 begin touch, 1 end touch, 2 hit
	int a, b; // body ids, a <= b; 0: a body with no id (the ground, the joint anchor)
	float speed; // hit: approach speed (m/s); 0 for begin and end
} Contact;

typedef struct Grave
{
	b3ShapeId shape;
	int id;
} Grave;

typedef struct Mover
{
	b3Capsule capsule; // relative to pos
	b3Pos pos;
	b3Vec3 vel;
	float pogoVel;
	int onGround;
	int planeCount;
	b3CollisionPlane planes[MOVER_PLANES];
	b3Pos points[MOVER_PLANES];
	b3ShapeId shapes[MOVER_PLANES];
	b3Vec3 normals[MOVER_PLANES]; // the touched surfaces' normals, for pushes (planes hold steep ones flattened)
	float speed, gravity, jump, pogoRest, minNormal; // mover-tune; the MOVER_ constants by default
	int body;										 // a kinematic capsule that follows it, so rays and overlaps see it
} Mover;

typedef struct Ext
{
	int* mask;					 // Kiln lifecycle masks (bit 0: alive), or null: every slot 0..n is live
	int lastN;					 // n of the last sync
	int owner[MAX_BODIES + 1];	 // owner[id]: the entity whose Body held id at the last sync, else -1
	int freeIds[MAX_BODIES];	 // removed ids, reused last-in first-out
	int nfree;
	int hasAnchor;
	b3BodyId anchor;			 // body 0 in joint ports: a static body at the origin
	int nj;
	b3JointId joints[MAX_JOINTS];
	int nm;
	Mover movers[MAX_MOVERS];
	int nc;
	Contact contacts[MAX_CONTACTS]; // the last step's contact events, sorted
	int ng;
	Grave graves[MAX_GRAVES];
	int np;
	b3Vec3 points[MAX_POINTS];
	int nmesh;
	struct { int id; b3MeshData* data; } meshes[MAX_MESHES];
} Ext;

static void kiln_ext_reset( void )
{
	for ( int i = 0; i < g_ext->nmesh; i++ )
		b3DestroyMesh( g_ext->meshes[i].data ); // clear() destroyed the world, and its shapes, first
	int* mask = g_ext->mask;
	memset( g_ext, 0, sizeof( Ext ) );
	g_ext->mask = mask;
	for ( int i = 0; i <= MAX_BODIES; i++ )
		g_ext->owner[i] = -1;
}

EXPORT( "kiln_ext" ) void kiln_ext( int* mask )
{
	if ( !g_ext )
		g_ext = (Ext*)calloc( 1, sizeof( Ext ) );
	g_ext->mask = mask;
	kiln_ext_reset();
}

// bodies that exist now (kiln_bodies: ids ever handed out)
EXPORT( "kiln_live" ) int kiln_live( void )
{
	int c = 0;
	for ( int i = 0; i < g_n; i++ )
		c += !B3_IS_NULL( g_bodies[i] );
	return c;
}

static int ext_live( int entity, int id )
{
	if ( g_ext->mask && !( g_ext->mask[entity] & 1 ) )
		return 0; // despawned: Physics.step destroys its body (sweep)
	if ( B3_IS_NULL( g_bodies[id - 1] ) )
		return 0;
	g_ext->owner[id] = entity;
	return 1;
}

static int kiln_id( b3ShapeId s )
{
	return (int)(intptr_t)b3Body_GetUserData( b3Shape_GetBody( s ) );
}

static int ext_body( b3BodyType type, float x, float y, float z, b3Quat q, float density, const b3HullData* hull,
					 const b3Sphere* sphere, const b3Capsule* capsule, const b3MeshData* mesh )
{
	world();
	int id;
	if ( g_ext->nfree )
		id = g_ext->freeIds[--g_ext->nfree];
	else if ( g_n < MAX_BODIES )
		id = ++g_n;
	else
		return 0;
	b3BodyDef bd = b3DefaultBodyDef();
	bd.type = type;
	bd.position = (b3Pos){ x, y, z };
	bd.rotation = q;
	bd.userData = (void*)(intptr_t)id;
	if ( g_sleep >= 0.0f )
		bd.sleepThreshold = g_sleep;
	b3BodyId b = b3CreateBody( g_world, &bd );
	b3ShapeDef sd = shape( density );
	sd.enableContactEvents = true;
	sd.enableHitEvents = true;
	sd.filter.maskBits = ~MOVER_BIT; // movers' capsules are seen by queries, never collided with
	if ( hull )
		b3CreateHullShape( b, &sd, hull );
	else if ( sphere )
		b3CreateSphereShape( b, &sd, sphere );
	else if ( mesh )
		b3CreateMeshShape( b, &sd, mesh, (b3Vec3){ 1.0f, 1.0f, 1.0f } );
	else
		b3CreateCapsuleShape( b, &sd, capsule );
	g_bodies[id - 1] = b;
	g_ext->owner[id] = -1;
	return id;
}

static int valid( int id )
{
	return id >= 1 && id <= g_n && !B3_IS_NULL( g_bodies[id - 1] );
}

// sphere ( Pos f32 f32 -- i32 ): a dynamic sphere: centre, radius, density
EXPORT( "sphere" ) int phys_sphere( float x, float y, float z, float r, float density )
{
	b3Sphere s = { { 0.0f, 0.0f, 0.0f }, r };
	return ext_body( b3_dynamicBody, x, y, z, b3Quat_identity, density, 0, &s, 0, 0 );
}

// capsule ( Pos f32 f32 f32 -- i32 ): a dynamic capsule along local y: centre, half height of the segment, radius, density
EXPORT( "capsule" ) int phys_capsule( float x, float y, float z, float hh, float r, float density )
{
	b3Capsule c = { { 0.0f, -hh, 0.0f }, { 0.0f, hh, 0.0f }, r };
	return ext_body( b3_dynamicBody, x, y, z, b3Quat_identity, density, 0, 0, &c, 0 );
}

static b3Quat axis_angle( float angle, float ax, float ay, float az )
{
	b3Vec3 axis = { ax, ay, az };
	float k = b3Length( axis );
	return k > 1e-6f ? b3MakeQuatFromAxisAngle( b3MulSV( 1.0f / k, axis ), angle ) : b3Quat_identity;
}

// fixed-box ( Pos v3 f32 v3 -- i32 ): a static box: centre, half extents, rotation angle (radians) about an axis
EXPORT( "fixed-box" ) int phys_fixed_box( float x, float y, float z, float hx, float hy, float hz, float angle, float ax,
										  float ay, float az )
{
	b3BoxHull hull = b3MakeBoxHull( hx, hy, hz );
	return ext_body( b3_staticBody, x, y, z, axis_angle( angle, ax, ay, az ), 1.0f, &hull.base, 0, 0, 0 );
}

// kinematic-box ( Pos v3 -- i32 ): a kinematic box (centre, half extents): moved only by velocity, spin and move-to,
// it pushes dynamic bodies as if infinitely heavy and is not pushed back
EXPORT( "kinematic-box" ) int phys_kinematic_box( float x, float y, float z, float hx, float hy, float hz )
{
	b3BoxHull hull = b3MakeBoxHull( hx, hy, hz );
	return ext_body( b3_kinematicBody, x, y, z, b3Quat_identity, 1.0f, &hull.base, 0, 0, 0 );
}

// velocity ( i32 v3 -- ): set a body's linear velocity (m/s); wakes it. Static and unknown ids are ignored.
EXPORT( "velocity" ) void phys_velocity( int id, float x, float y, float z )
{
	if ( g_ext && valid( id ) && b3Body_GetType( g_bodies[id - 1] ) != b3_staticBody )
		b3Body_SetLinearVelocity( g_bodies[id - 1], (b3Vec3){ x, y, z } );
}

// spin ( i32 v3 -- ): set a body's angular velocity (rad/s about the vector's direction); wakes it
EXPORT( "spin" ) void phys_spin( int id, float x, float y, float z )
{
	if ( g_ext && valid( id ) && b3Body_GetType( g_bodies[id - 1] ) != b3_staticBody )
		b3Body_SetAngularVelocity( g_bodies[id - 1], (b3Vec3){ x, y, z } );
}

// move-to ( i32 Pos f32 v3 -- ): a kinematic body reaches this pose (centre, angle about an axis) at the end of the
// next step: Box3D sets the velocities that take it there, so it pushes what is in its way on the way
EXPORT( "move-to" ) void phys_move_to( int id, float x, float y, float z, float angle, float ax, float ay, float az )
{
	if ( !g_ext || !valid( id ) || b3Body_GetType( g_bodies[id - 1] ) != b3_kinematicBody )
		return;
	b3WorldTransform t = { { x, y, z }, axis_angle( angle, ax, ay, az ) };
	b3Body_SetTargetTransform( g_bodies[id - 1], t, 1.0f / 60.0f, true );
}

// point ( v3 -- ): queue a point (relative to the body's centre) for the next hull or fixed-mesh; past 16,384 dropped
EXPORT( "point" ) void phys_point( float x, float y, float z )
{
	if ( g_ext && g_ext->np < MAX_POINTS )
		g_ext->points[g_ext->np++] = (b3Vec3){ x, y, z };
}

// hull ( Pos f32 -- i32 ): the convex hull of the queued points (at most 128 of its vertices kept) as a body at a
// centre with a density; density 0 or less: static. Empties the queue. 0: no hull (fewer than 4 points, all in a plane)
EXPORT( "hull" ) int phys_hull( float x, float y, float z, float density )
{
	if ( !g_ext )
		return 0;
	b3HullData* h = b3CreateHull( g_ext->points, g_ext->np, B3_MAX_HULL_VERTICES );
	g_ext->np = 0;
	if ( !h )
		return 0;
	int id = ext_body( density > 0.0f ? b3_dynamicBody : b3_staticBody, x, y, z, b3Quat_identity, density, h, 0, 0, 0 );
	b3DestroyHull( h ); // the shape keeps its own copy
	return id;
}

// fixed-mesh ( Pos -- i32 ): a static triangle mesh from the queued points, three corners per triangle (counter-clockwise
// seen from the side things rest on), placed at a centre. Empties the queue. 0: no triangles. For level geometry
// (data level v3[] mesh "level.glb"); only convex shapes collide with it, and it never moves.
EXPORT( "fixed-mesh" ) int phys_fixed_mesh( float x, float y, float z )
{
	if ( !g_ext )
		return 0;
	int n = g_ext->np / 3;
	g_ext->np = 0;
	if ( n < 1 || g_ext->nmesh >= MAX_MESHES )
		return 0;
	int* idx = (int*)malloc( 3 * n * sizeof( int ) );
	for ( int i = 0; i < 3 * n; i++ )
		idx[i] = i;
	b3MeshDef def = { 0 };
	def.vertices = g_ext->points;
	def.indices = idx;
	def.vertexCount = 3 * n;
	def.triangleCount = n;
	def.weldVertices = true;
	def.weldTolerance = 1e-4f;
	def.identifyEdges = true; // shared edges: no snags where triangles meet
	b3MeshData* mesh = b3CreateMesh( &def, 0, 0 );
	kiln_free_zeroed( idx, 3 * n * sizeof( int ) );
	if ( !mesh )
		return 0;
	int id = ext_body( b3_staticBody, x, y, z, b3Quat_identity, 1.0f, 0, 0, 0, mesh );
	if ( !id )
	{
		b3DestroyMesh( mesh );
		return 0;
	}
	g_ext->meshes[g_ext->nmesh].id = id;
	g_ext->meshes[g_ext->nmesh++].data = mesh;
	return id;
}

// remove ( i32 -- ): destroy a body (and its joints); its id is reused by the next body made. Unknown ids are ignored.
// The entity that owned it at the last sync lets go of it (its Body becomes 0, if it still holds the id): otherwise,
// with that entity despawned this tick, the tick's sync would hand it the next body made (the reused id) and the
// next step's sweep would destroy that body.
static void destroy( int id );
EXPORT( "remove" ) void phys_remove( int id )
{
	if ( !g_ext || !valid( id ) )
		return;
	int e = g_ext->owner[id];
	if ( g_body && e >= 0 && g_body[e] == id )
		g_body[e] = 0;
	destroy( id );
}

static void destroy( int id )
{
	b3ShapeId sh;
	if ( g_ext->ng < MAX_GRAVES && b3Body_GetShapes( g_bodies[id - 1], &sh, 1 ) == 1 )
		g_ext->graves[g_ext->ng++] = (Grave){ sh, id };
	b3DestroyBody( g_bodies[id - 1] );
	g_bodies[id - 1] = b3_nullBodyId;
	for ( int i = 0; i < g_ext->nmesh; i++ )
		if ( g_ext->meshes[i].id == id )
		{
			b3DestroyMesh( g_ext->meshes[i].data );
			g_ext->meshes[i] = g_ext->meshes[--g_ext->nmesh];
			break;
		} // owner[id] stays until the id is reused: an end-touch event still names the entity
	g_ext->freeIds[g_ext->nfree++] = id;
}

static void kiln_last_n( int n )
{
	g_ext->lastN = n;
}

// a body whose entity despawned since the last sync (dead in the lifecycle mask, and that entity owned it then)
// goes before the next step, so a despawned entity's body never takes part in another step
static void sweep( void )
{
	if ( !g_ext->mask || !g_body )
		return;
	for ( int i = 0; i < g_ext->lastN; i++ )
	{
		int id = g_body[i];
		if ( !( g_ext->mask[i] & 1 ) && valid( id ) && g_ext->owner[id] == i )
			destroy( id ); // the dead entity's Body column is left as it is
	}
}

// clear ( -- ): destroy the whole world (bodies, joints, movers, the ground); ids start at 1 again. For a reset.
EXPORT( "clear" ) void phys_clear( void )
{
	if ( g_live )
		b3DestroyWorld( g_world );
	g_live = 0;
	g_hasGround = 0;
	g_n = 0;
	if ( g_ext )
		kiln_ext_reset();
}

// ---- queries: called from kiln_mv.c, which returns their results as multiple values ----
typedef struct RayCtx
{
	int hit, id;
	float fraction;
	b3Pos point;
	b3Vec3 normal;
} RayCtx;

static float ray_hit( b3ShapeId s, b3Pos p, b3Vec3 n, float f, uint64_t material, int tri, int child, void* c )
{
	RayCtx* r = (RayCtx*)c;
	int id = kiln_id( s );
	if ( !r->hit || f < r->fraction || ( f == r->fraction && id < r->id ) )
		*r = (RayCtx){ 1, id, f, p, n };
	return 1.0f; // keep going: the closest hit with the lowest id wins whatever order the tree reports them in
}

void kiln_ray( const float* in, float* out )
{
	world();
	RayCtx r = { 0 };
	b3Pos o = { in[0], in[1], in[2] };
	b3Vec3 d = { in[3] - in[0], in[4] - in[1], in[5] - in[2] };
	if ( b3Dot( d, d ) > 0.0f )
		b3World_CastRay( g_world, o, d, b3DefaultQueryFilter(), ray_hit, &r );
	int* o32 = (int*)out;
	o32[0] = r.hit;
	o32[1] = r.hit && r.id >= 1 ? g_ext->owner[r.id] : -1;
	float v[7] = { r.point.x, r.point.y, r.point.z, r.normal.x, r.normal.y, r.normal.z, r.hit ? r.fraction : 1.0f };
	for ( int i = 0; i < 7; i++ )
		out[2 + i] = v[i];
}

typedef struct OverlapCtx
{
	int count, first;
} OverlapCtx;

static bool overlap_hit( b3ShapeId s, void* c )
{
	OverlapCtx* o = (OverlapCtx*)c;
	int id = kiln_id( s );
	if ( id < 1 )
		return true; // the ground and the joint anchor have no id
	o->count++;
	int e = g_ext->owner[id];
	if ( e >= 0 && ( o->first < 0 || e < o->first ) )
		o->first = e;
	return true;
}

// in: centre xyz, then the radius (sphere) or half extents (box); out: count, first entity
void kiln_overlap( const float* in, int box, int* out )
{
	world();
	b3Vec3 pts[8];
	b3ShapeProxy proxy;
	if ( box )
	{
		for ( int i = 0; i < 8; i++ )
			pts[i] = (b3Vec3){ i & 1 ? in[3] : -in[3], i & 2 ? in[4] : -in[4], i & 4 ? in[5] : -in[5] };
		proxy = (b3ShapeProxy){ pts, 8, 0.0f };
	}
	else
	{
		pts[0] = (b3Vec3){ 0.0f, 0.0f, 0.0f };
		proxy = (b3ShapeProxy){ pts, 1, in[3] };
	}
	OverlapCtx o = { 0, -1 };
	b3World_OverlapShape( g_world, (b3Pos){ in[0], in[1], in[2] }, &proxy, b3DefaultQueryFilter(), overlap_hit, &o );
	out[0] = o.count;
	out[1] = o.first;
}

// ---- joints: body 0 is the world ----
static b3BodyId joint_body( int id )
{
	if ( id != 0 )
		return valid( id ) ? g_bodies[id - 1] : b3_nullBodyId;
	if ( !g_ext->hasAnchor )
	{
		b3BodyDef bd = b3DefaultBodyDef();
		g_ext->anchor = b3CreateBody( g_world, &bd );
		g_ext->hasAnchor = 1;
	}
	return g_ext->anchor;
}

static int add_joint( b3JointId j )
{
	if ( g_ext->nj >= MAX_JOINTS )
		return 0;
	g_ext->joints[g_ext->nj++] = j;
	return g_ext->nj;
}

// hinge-joint ( i32 i32 v3 v3 -- i32 ): bodies a and b turn about a world axis through a world anchor; returns a joint id (0: bad body)
EXPORT( "hinge-joint" ) int phys_hinge( int a, int b, float px, float py, float pz, float ax, float ay, float az )
{
	world();
	b3BodyId A = joint_body( a ), B = joint_body( b );
	b3Vec3 axis = { ax, ay, az };
	float k = b3Length( axis );
	if ( B3_IS_NULL( A ) || B3_IS_NULL( B ) || a == b || g_ext->nj >= MAX_JOINTS || k < 1e-6f )
		return 0;
	b3Quat q = b3ComputeQuatBetweenUnitVectors( b3Vec3_axisZ, b3MulSV( 1.0f / k, axis ) ); // Box3D hinges turn about local z
	b3Pos p = { px, py, pz };
	b3RevoluteJointDef jd = b3DefaultRevoluteJointDef();
	jd.base.bodyIdA = A;
	jd.base.bodyIdB = B;
	jd.base.localFrameA = (b3Transform){ b3Body_GetLocalPoint( A, p ), b3InvMulQuat( b3Body_GetRotation( A ), q ) };
	jd.base.localFrameB = (b3Transform){ b3Body_GetLocalPoint( B, p ), b3InvMulQuat( b3Body_GetRotation( B ), q ) };
	return add_joint( b3CreateRevoluteJoint( g_world, &jd ) );
}

// distance-joint ( i32 i32 v3 v3 -- i32 ): world point pa on a and pb on b stay their current distance apart
EXPORT( "distance-joint" ) int phys_distance( int a, int b, float ax, float ay, float az, float bx, float by, float bz )
{
	world();
	b3BodyId A = joint_body( a ), B = joint_body( b );
	if ( B3_IS_NULL( A ) || B3_IS_NULL( B ) || a == b || g_ext->nj >= MAX_JOINTS )
		return 0;
	b3Pos pa = { ax, ay, az }, pb = { bx, by, bz };
	b3DistanceJointDef jd = b3DefaultDistanceJointDef();
	jd.base.bodyIdA = A;
	jd.base.bodyIdB = B;
	jd.base.localFrameA.p = b3Body_GetLocalPoint( A, pa );
	jd.base.localFrameB.p = b3Body_GetLocalPoint( B, pb );
	jd.length = b3Length( b3SubPos( pb, pa ) );
	return add_joint( b3CreateDistanceJoint( g_world, &jd ) );
}

// a live joint of a type, or the null id: joints die with their bodies, and ids are never reused
static b3JointId joint_of( int id, b3JointType type )
{
	if ( !g_ext || id < 1 || id > g_ext->nj || !b3Joint_IsValid( g_ext->joints[id - 1] ) ||
		 b3Joint_GetType( g_ext->joints[id - 1] ) != type )
		return b3_nullJointId;
	return g_ext->joints[id - 1];
}

// hinge-limits ( i32 f32 f32 -- ): the hinge turns only between lower and upper (radians, from its angle when made)
EXPORT( "hinge-limits" ) void phys_hinge_limits( int id, float lower, float upper )
{
	b3JointId j = joint_of( id, b3_revoluteJoint );
	if ( B3_IS_NULL( j ) )
		return;
	b3RevoluteJoint_SetLimits( j, lower, upper );
	b3RevoluteJoint_EnableLimit( j, true );
	b3Joint_WakeBodies( j );
}

// hinge-motor ( i32 f32 f32 -- ): drive the hinge at a speed (rad/s) with at most this torque (N m); torque 0: off
EXPORT( "hinge-motor" ) void phys_hinge_motor( int id, float speed, float torque )
{
	b3JointId j = joint_of( id, b3_revoluteJoint );
	if ( B3_IS_NULL( j ) )
		return;
	b3RevoluteJoint_SetMotorSpeed( j, speed );
	b3RevoluteJoint_SetMaxMotorTorque( j, torque );
	b3RevoluteJoint_EnableMotor( j, torque > 0.0f );
	b3Joint_WakeBodies( j );
}

// distance-spring ( i32 f32 f32 -- ): the distance joint becomes a spring (frequency in Hz, damping ratio) around its
// length; hertz 0: rigid again
EXPORT( "distance-spring" ) void phys_distance_spring( int id, float hertz, float damping )
{
	b3JointId j = joint_of( id, b3_distanceJoint );
	if ( B3_IS_NULL( j ) )
		return;
	b3DistanceJoint_SetSpringHertz( j, hertz );
	b3DistanceJoint_SetSpringDampingRatio( j, damping );
	b3DistanceJoint_EnableSpring( j, hertz > 0.0f );
	b3Joint_WakeBodies( j );
}

// distance-limits ( i32 f32 f32 -- ): a sprung distance joint stays between min and max length (m)
EXPORT( "distance-limits" ) void phys_distance_limits( int id, float lo, float hi )
{
	b3JointId j = joint_of( id, b3_distanceJoint );
	if ( B3_IS_NULL( j ) )
		return;
	b3DistanceJoint_SetLengthRange( j, lo, hi );
	b3DistanceJoint_EnableLimit( j, true );
	b3Joint_WakeBodies( j );
}

// remove-joint ( i32 -- ): destroy one joint, waking its bodies; its id is not reused. Unknown or dead ids are ignored.
EXPORT( "remove-joint" ) void phys_remove_joint( int id )
{
	if ( !g_ext || id < 1 || id > g_ext->nj || !b3Joint_IsValid( g_ext->joints[id - 1] ) )
		return;
	b3DestroyJoint( g_ext->joints[id - 1], true );
	g_ext->joints[id - 1] = b3_nullJointId;
}

// ---- character movers: Box3D's geometric mover (samples/geometric_mover.cpp), ported to C ----
// A capsule outside the simulation, driven by queries: Quake-style friction and acceleration, gravity,
// a downward "pogo" spring ray that holds it above the ground (it walks up steps lower than the gap),
// a plane solver that slides it along walls and slopes, and an impulse on each dynamic body it touches.
#define MOVER_MAX_SPEED 6.0f
#define MOVER_MIN_SPEED 0.01f
#define MOVER_STOP_SPEED 1.0f
#define MOVER_ACCELERATE 30.0f
#define MOVER_FRICTION 4.0f
#define MOVER_GRAVITY 15.0f
#define MOVER_JUMP 5.0f
#define MOVER_POGO_REST 0.5f
#define MOVER_POGO_HERTZ 4.0f
#define MOVER_POGO_DAMPING 0.7f
#define MOVER_MIN_GROUND_NORMAL 0.6f // cos 53 degrees: steeper ground is a wall to slide down

// mover ( Pos f32 f32 -- i32 ): a mover capsule at a centre, with a segment half height and a radius; returns its id (0: full)
EXPORT( "mover" ) int phys_mover( float x, float y, float z, float hh, float r )
{
	world();
	if ( g_ext->nm >= MAX_MOVERS )
		return 0;
	Mover* m = &g_ext->movers[g_ext->nm++];
	*m = (Mover){ 0 };
	m->capsule = (b3Capsule){ { 0.0f, -hh, 0.0f }, { 0.0f, hh, 0.0f }, r };
	m->pos = (b3Pos){ x, y, z };
	m->speed = MOVER_MAX_SPEED;
	m->gravity = MOVER_GRAVITY;
	m->jump = MOVER_JUMP;
	m->pogoRest = MOVER_POGO_REST;
	m->minNormal = MOVER_MIN_GROUND_NORMAL;
	m->body = ext_body( b3_kinematicBody, x, y, z, b3Quat_identity, 1.0f, 0, 0, &m->capsule, 0 );
	b3ShapeId sh;
	if ( m->body && b3Body_GetShapes( g_bodies[m->body - 1], &sh, 1 ) == 1 )
		b3Shape_SetFilter( sh, (b3Filter){ MOVER_BIT, B3_DEFAULT_MASK_BITS, 0 }, false );
	return g_ext->nm;
}

// mover-body ( i32 -- i32 ): the body id of a mover's capsule (0: none). Put it in the character's Body: then rays
// and overlaps report the character's entity, and sync writes its pose. It collides with nothing.
EXPORT( "mover-body" ) int phys_mover_body( int id )
{
	return g_ext && id >= 1 && id <= g_ext->nm ? g_ext->movers[id - 1].body : 0;
}

// mover-tune ( i32 f32 f32 f32 f32 f32 -- ): top speed (m/s), gravity (m/s^2), jump speed (m/s), step height (m: the
// gap the ground spring holds under the capsule; it walks onto anything lower) and steepest walkable slope (radians).
// The defaults: 6, 15, 5, 0.5 and 53 degrees.
EXPORT( "mover-tune" ) void phys_mover_tune( int id, float speed, float gravity, float jump, float step, float slope )
{
	if ( !g_ext || id < 1 || id > g_ext->nm )
		return;
	Mover* m = &g_ext->movers[id - 1];
	m->speed = speed;
	m->gravity = gravity;
	m->jump = jump;
	m->pogoRest = step;
	m->minNormal = cosf( slope );
}

static bool mover_planes( b3ShapeId s, const b3PlaneResult* planes, int count, void* c )
{
	Mover* m = (Mover*)c;
	for ( int i = 0; i < count && m->planeCount < MOVER_PLANES; i++ )
	{
		// ground steeper than the walkable slope is a wall: its plane turns vertical, so walking can't slide up it
		b3Plane plane = planes[i].plane;
		m->normals[m->planeCount] = plane.normal;
		if ( plane.normal.y > 0.0f && plane.normal.y < m->minNormal )
		{
			b3Vec3 flat = { plane.normal.x, 0.0f, plane.normal.z };
			float k = b3Length( flat );
			if ( k > 1e-6f )
				plane.normal = b3MulSV( 1.0f / k, flat );
		}
		m->planes[m->planeCount] = (b3CollisionPlane){ plane, FLT_MAX, 0.0f, true };
		m->points[m->planeCount] = b3OffsetPos( m->pos, planes[i].point );
		m->shapes[m->planeCount] = s;
		m->planeCount++;
	}
	return true;
}

// an infinite-mass push on every dynamic body the mover touches (a contact's normal constraint, all on the body)
static void mover_push( Mover* m )
{
	for ( int i = 0; i < m->planeCount; i++ )
	{
		b3BodyId b = b3Shape_GetBody( m->shapes[i] );
		if ( b3Body_GetType( b ) != b3_dynamicBody )
			continue;
		b3Pos point = m->points[i];
		b3Vec3 normal = b3Neg( m->normals[i] ); // plane normals point at the mover
		b3Vec3 r = b3SubPos( point, b3Body_GetWorldCenter( b ) );
		b3Vec3 rn = b3Cross( r, normal );
		float k = b3Body_GetInverseMass( b ) + b3Dot( rn, b3MulMV( b3Body_GetWorldInverseRotationalInertia( b ), rn ) );
		float mass = k > 0.0f ? 1.0f / k : 0.0f;
		b3Vec3 v = b3Add( b3Body_GetLinearVelocity( b ), b3Cross( b3Body_GetAngularVelocity( b ), r ) );
		float vn = b3Dot( b3Sub( v, m->vel ), normal );
		float impulse = b3MaxFloat( -mass * vn, 0.0f );
		if ( impulse > 0.0f )
			b3Body_ApplyLinearImpulse( b, b3MulSV( impulse, normal ), point, true );
	}
}

// walk: one 1/60 s update of mover id toward a wished horizontal velocity (m/s, y ignored), jumping when asked
// and on the ground. out: centre x y z, on-ground (as an int bit pattern)
void kiln_walk( int id, const float* in, float* out )
{
	world();
	if ( id < 1 || id > g_ext->nm )
	{
		out[0] = out[1] = out[2] = 0.0f;
		( (int*)out )[3] = 0;
		return;
	}
	Mover* m = &g_ext->movers[id - 1];
	const float dt = 1.0f / 60.0f;
	if ( in[3] != 0.0f && m->onGround )
	{
		m->vel.y = m->jump;
		m->onGround = 0;
	}
	// friction
	float speed = b3Length( m->vel );
	if ( speed < MOVER_MIN_SPEED )
		m->vel.x = m->vel.z = 0.0f;
	else
	{
		float control = speed < MOVER_STOP_SPEED ? MOVER_STOP_SPEED : speed;
		float ratio = b3MaxFloat( 0.0f, speed - control * MOVER_FRICTION * dt ) / speed;
		m->vel.x *= ratio;
		m->vel.z *= ratio;
	}
	// accelerate toward the wished velocity
	float wish;
	b3Vec3 dir = b3GetLengthAndNormalize( &wish, (b3Vec3){ in[0], 0.0f, in[2] } );
	wish = b3MinFloat( wish, m->speed );
	if ( m->onGround )
		m->vel.y = 0.0f;
	float add = wish - b3Dot( m->vel, dir );
	if ( add > 0.0f )
		m->vel = b3MulAdd( m->vel, b3MinFloat( MOVER_ACCELERATE * m->speed * dt, add ), dir );
	m->vel.y -= m->gravity * dt;

	// ground: a spring ray down from the bottom sphere, unless moving up (a jump) or the ground is too steep
	b3QueryFilter self = { B3_DEFAULT_CATEGORY_BITS, ~MOVER_BIT, 0, 0 }; // its own queries skip movers' capsules
	float rayLength = m->pogoRest + m->capsule.radius;
	b3RayResult ray = b3World_CastRayClosest( g_world, b3OffsetPos( m->pos, m->capsule.center1 ), (b3Vec3){ 0.0f, -rayLength, 0.0f },
											  self );
	if ( !ray.hit || m->vel.y > 0.0f || ray.normal.y < m->minNormal )
	{
		m->onGround = 0;
		m->pogoVel = 0.0f;
	}
	else
	{
		m->onGround = 1;
		m->pogoVel = b3SpringDamper( MOVER_POGO_HERTZ, MOVER_POGO_DAMPING, ray.fraction * rayLength - m->pogoRest, m->pogoVel, dt );
	}

	// standing on a kinematic body (a moving platform): carried along with the ground under it
	b3Vec3 carry = b3Vec3_zero;
	if ( m->onGround && b3Body_GetType( b3Shape_GetBody( ray.shapeId ) ) == b3_kinematicBody )
		carry = b3Body_GetWorldPointVelocity( b3Shape_GetBody( ray.shapeId ), ray.point );

	b3Pos target = b3OffsetPos( m->pos, b3MulSV( dt, (b3Vec3){ m->vel.x + carry.x, m->vel.y + m->pogoVel + carry.y, m->vel.z + carry.z } ) );
	for ( int it = 0; it < 5; it++ )
	{
		m->planeCount = 0;
		b3World_CollideMover( g_world, m->pos, &m->capsule, self, mover_planes, m );
		b3PlaneSolverResult r = b3SolvePlanes( b3SubPos( target, m->pos ), m->planes, m->planeCount );
		float f = b3World_CastMover( g_world, m->pos, &m->capsule, r.delta, self, 0, 0 );
		b3Vec3 delta = b3MulSV( f, r.delta );
		m->pos = b3OffsetPos( m->pos, delta );
		if ( b3Dot( delta, delta ) < 0.0001f )
			break;
	}
	mover_push( m );
	m->vel = b3ClipVector( m->vel, m->planes, m->planeCount );
	if ( valid( m->body ) )
		b3Body_SetTransform( g_bodies[m->body - 1], m->pos, b3Quat_identity );
	out[0] = m->pos.x;
	out[1] = m->pos.y;
	out[2] = m->pos.z;
	( (int*)out )[3] = m->onGround;
}

// ---- contact events: begin touch, end touch and hits, from the last step, in a fixed order ----
// Box3D reports them in its own (deterministic) order; they are sorted by kind, then body ids, then speed, so the
// order never depends on how Box3D's arrays happen to be laid out. An end event may name a shape whose body was
// removed since the last step: its id comes from the graves remove() leaves.
static int shape_kiln_id( b3ShapeId s )
{
	if ( b3Shape_IsValid( s ) )
		return kiln_id( s );
	for ( int i = 0; i < g_ext->ng; i++ )
		if ( B3_ID_EQUALS( g_ext->graves[i].shape, s ) )
			return g_ext->graves[i].id;
	return 0;
}

// p before q. Sorted by a merge sort written out here, not qsort: a comparator passed by pointer takes a slot
// in the function table, which renumbers Box3D's own callbacks, whose table indices live in its world.
static int contact_cmp( const Contact* p, const Contact* q )
{
	if ( p->kind != q->kind )
		return p->kind - q->kind;
	if ( p->a != q->a )
		return p->a - q->a;
	if ( p->b != q->b )
		return p->b - q->b;
	return p->speed < q->speed ? -1 : p->speed > q->speed ? 1 : 0;
}

static void collect_contacts( void )
{
	b3ContactEvents ev = b3World_GetContactEvents( g_world );
	int n = ev.beginCount + ev.endCount + ev.hitCount, k = 0;
	Contact* all = (Contact*)malloc( ( n ? n : 1 ) * sizeof( Contact ) );
	for ( int i = 0; i < ev.beginCount; i++ )
		all[k++] = (Contact){ 0, shape_kiln_id( ev.beginEvents[i].shapeIdA ), shape_kiln_id( ev.beginEvents[i].shapeIdB ), 0.0f };
	for ( int i = 0; i < ev.endCount; i++ )
		all[k++] = (Contact){ 1, shape_kiln_id( ev.endEvents[i].shapeIdA ), shape_kiln_id( ev.endEvents[i].shapeIdB ), 0.0f };
	for ( int i = 0; i < ev.hitCount; i++ )
		all[k++] = (Contact){ 2, shape_kiln_id( ev.hitEvents[i].shapeIdA ), shape_kiln_id( ev.hitEvents[i].shapeIdB ), ev.hitEvents[i].approachSpeed };
	for ( int i = 0; i < n; i++ )
		if ( all[i].a > all[i].b )
		{
			int t = all[i].a;
			all[i].a = all[i].b;
			all[i].b = t;
		}
	Contact* tmp = (Contact*)malloc( ( n ? n : 1 ) * sizeof( Contact ) );
	for ( int w = 1; w < n; w *= 2 ) // bottom-up merge sort: stable, n log n
	{
		for ( int lo = 0; lo < n; lo += 2 * w )
		{
			int mid = lo + w < n ? lo + w : n, hi = lo + 2 * w < n ? lo + 2 * w : n, i = lo, j = mid, t = lo;
			while ( i < mid && j < hi )
				tmp[t++] = contact_cmp( &all[j], &all[i] ) < 0 ? all[j++] : all[i++];
			while ( i < mid )
				tmp[t++] = all[i++];
			while ( j < hi )
				tmp[t++] = all[j++];
		}
		Contact* sw = all;
		all = tmp;
		tmp = sw;
	}
	kiln_free_zeroed( tmp, ( n ? n : 1 ) * sizeof( Contact ) );
	g_ext->nc = n < MAX_CONTACTS ? n : MAX_CONTACTS;
	memcpy( g_ext->contacts, all, g_ext->nc * sizeof( Contact ) );
	kiln_free_zeroed( all, ( n ? n : 1 ) * sizeof( Contact ) );
	g_ext->ng = 0;
}

// contacts ( -- i32 ): how many contact events the last step made (at most 4096)
EXPORT( "contacts" ) int phys_contacts( void )
{
	return g_ext ? g_ext->nc : 0;
}

// for kiln_mv.c: contact k as kind, entity a, entity b (-1: none), speed. Entities are the bodies' owners at the
// last sync, so read contacts after Physics.sync. Out of range: kind -1.
void kiln_contact( int k, float* out )
{
	int* o = (int*)out;
	if ( !g_ext || k < 0 || k >= g_ext->nc )
	{
		o[0] = -1;
		o[1] = o[2] = -1;
		out[3] = 0.0f;
		return;
	}
	Contact c = g_ext->contacts[k];
	o[0] = c.kind;
	o[1] = c.a >= 1 ? g_ext->owner[c.a] : -1;
	o[2] = c.b >= 1 ? g_ext->owner[c.b] : -1;
	out[3] = c.speed;
}
