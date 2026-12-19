// The ports of kiln.c that return more than one value. Kiln types a port ( v3 v3 -- bool Entity v3 v3 f32 ) as a
// wasm function with nine results, so these exports must return multiple values: this file alone is compiled with
// clang's experimental multivalue ABI (build-kiln.sh), which returns a struct of scalars as one value per field.
// Each export only packs its arguments, calls the plain-ABI code in kiln.c through pointers, and returns.
#define EXPORT( name ) __attribute__( ( export_name( name ), used ) )

void kiln_ray( const float* in, float* out );
void kiln_overlap( const float* in, int box, int* out );
void kiln_walk( int id, const float* in, float* out );
void kiln_contact( int k, float* out );

typedef struct { int hit, entity; float px, py, pz, nx, ny, nz, fraction; } Ray;
typedef struct { int count, first; } Overlap;
typedef struct { float x, y, z; int ground; } Walk;
typedef struct { int kind, a, b; float speed; } Contact;

// ray ( from:v3 to:v3 -- hit:bool Entity point:v3 normal:v3 fraction:f32 )
EXPORT( "ray" ) Ray phys_ray( float ax, float ay, float az, float bx, float by, float bz )
{
	float in[6] = { ax, ay, az, bx, by, bz };
	union { float f[9]; Ray r; } out;
	kiln_ray( in, out.f );
	return out.r;
}

// overlap-sphere ( centre:v3 radius:f32 -- count:i32 first:Entity )
EXPORT( "overlap-sphere" ) Overlap phys_overlap_sphere( float x, float y, float z, float r )
{
	float in[4] = { x, y, z, r };
	Overlap o;
	kiln_overlap( in, 0, &o.count );
	return o;
}

// overlap-box ( centre:v3 half:v3 -- count:i32 first:Entity ): an axis-aligned box
EXPORT( "overlap-box" ) Overlap phys_overlap_box( float x, float y, float z, float hx, float hy, float hz )
{
	float in[6] = { x, y, z, hx, hy, hz };
	Overlap o;
	kiln_overlap( in, 1, &o.count );
	return o;
}

// walk ( mover:i32 wish:v3 jump:bool -- Pos on-ground:bool )
EXPORT( "walk" ) Walk phys_walk( int id, float wx, float wy, float wz, int jump )
{
	float in[4] = { wx, wy, wz, jump ? 1.0f : 0.0f };
	union { float f[4]; Walk w; } out;
	kiln_walk( id, in, out.f );
	return out.w;
}

// contact ( k:i32 -- kind:i32 a:Entity b:Entity speed:f32 ): the last step's contact event k (0 begin, 1 end, 2 hit)
EXPORT( "contact" ) Contact phys_contact( int k )
{
	union { float f[4]; Contact c; } out;
	kiln_contact( k, out.f );
	return out.c;
}
