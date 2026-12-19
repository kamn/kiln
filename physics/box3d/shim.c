// Minimal Box3D shim for the Kiln physics bake-off.
// One world at a time. The caller passes a pointer to 7*n f32 (SoA: px py pz qx qy qz qw).
#include "box3d/box3d.h"
#include <stdlib.h>

#define EXPORT __attribute__( ( visibility( "default" ), used ) )

static b3WorldId g_world;
static b3BodyId* g_bodies;
static int g_n;

// Scene layout shared with bench.ts (keep in sync): W*W footprint, 10 layers, spacing 1.5,
// odd layers shifted by 0.5 so cubes overhang and topple into a pile.
EXPORT void world_create( int n )
{
	b3WorldDef wd = b3DefaultWorldDef();
	wd.gravity = (b3Vec3){ 0.0f, -9.81f, 0.0f };
	wd.workerCount = 1;
	g_world = b3CreateWorld( &wd );

	int w = 1;
	while ( w * w * 10 < n )
		w++;
	float half = 0.75f * w + 20.0f;

	b3ShapeDef sd = b3DefaultShapeDef();
	sd.density = 1.0f;
	sd.baseMaterial.friction = 0.6f;
	sd.baseMaterial.restitution = 0.0f;

	b3BodyDef gd = b3DefaultBodyDef();
	gd.position = (b3Pos){ 0.0f, -0.5f, 0.0f };
	b3BodyId ground = b3CreateBody( g_world, &gd );
	b3BoxHull gbox = b3MakeBoxHull( half, 0.5f, half );
	b3CreateHullShape( ground, &sd, &gbox.base );

	b3BoxHull cube = b3MakeCubeHull( 0.5f );
	g_bodies = malloc( sizeof( b3BodyId ) * n );
	g_n = n;
	for ( int i = 0; i < n; i++ )
	{
		int layer = i / ( w * w ), r = i % ( w * w );
		float off = ( layer & 1 ) ? 0.5f : 0.0f;
		b3BodyDef bd = b3DefaultBodyDef();
		bd.type = b3_dynamicBody;
		bd.position = (b3Pos){ 1.5f * ( r % w ) - 0.75f * w + off, 1.0f + 1.5f * layer, 1.5f * ( r / w ) - 0.75f * w + off };
		g_bodies[i] = b3CreateBody( g_world, &bd );
		b3CreateHullShape( g_bodies[i], &sd, &cube.base );
	}
}

EXPORT void world_step( float dt, int subSteps )
{
	b3World_Step( g_world, dt, subSteps );
}

EXPORT void world_sync( float* cols )
{
	int n = g_n;
	for ( int i = 0; i < n; i++ )
	{
		b3WorldTransform t = b3Body_GetTransform( g_bodies[i] );
		cols[i] = t.p.x;
		cols[n + i] = t.p.y;
		cols[2 * n + i] = t.p.z;
		cols[3 * n + i] = t.q.v.x;
		cols[4 * n + i] = t.q.v.y;
		cols[5 * n + i] = t.q.v.z;
		cols[6 * n + i] = t.q.s;
	}
}

// Resting = |v| < 0.1 m/s and |w| < 0.1 rad/s.
EXPORT int world_resting( void )
{
	int c = 0;
	for ( int i = 0; i < g_n; i++ )
	{
		b3Vec3 v = b3Body_GetLinearVelocity( g_bodies[i] ), a = b3Body_GetAngularVelocity( g_bodies[i] );
		if ( v.x * v.x + v.y * v.y + v.z * v.z < 0.01f && a.x * a.x + a.y * a.y + a.z * a.z < 0.01f )
			c++;
	}
	return c;
}

EXPORT void* cols_alloc( int floats )
{
	return malloc( sizeof( float ) * floats );
}

EXPORT void world_destroy( void )
{
	b3DestroyWorld( g_world );
	free( g_bodies );
	g_bodies = NULL;
	g_n = 0;
}
