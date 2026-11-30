// Standalone check of WriteMeshPartsAsStep (pcbnew/exporters/step/mesh_to_step.cpp) against OpenCascade
// alone: reads a flat VRML 2 model (Shape / Material / IndexedFaceSet, as easyeda2kicad and most
// library generators write them; the desktop reads any VRML through KiCad's own plugin), converts it,
// reads the STEP back and compares its bounding box with a reference STEP of the same part.
//
//   check_mesh_to_step MODEL.wrl OUT.step [REFERENCE.step]
//
// Prints one line of numbers and exits non-zero when the round trip or the comparison fails.

#include "../../pcbnew/exporters/step/mesh_to_step.h"

#include <cmath>
#include <cstdio>
#include <fstream>
#include <sstream>
#include <string>

#include <BRepBndLib.hxx>
#include <Bnd_Box.hxx>
#include <STEPControl_Reader.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS_Shape.hxx>

static bool numbersAfter( const std::string& s, size_t from, std::vector<double>& out, size_t& end )
{
    size_t a = s.find( '[', from ), b = s.find( ']', a );
    if( a == std::string::npos || b == std::string::npos )
        return false;
    std::string body = s.substr( a + 1, b - a - 1 );
    for( char& c : body )
        if( c == ',' )
            c = ' ';
    std::istringstream in( body );
    double v;
    while( in >> v )
        out.push_back( v );
    end = b;
    return true;
}

static std::vector<MESH_TO_STEP_PART> readFlatVrml( const std::string& path )
{
    std::ifstream f( path );
    std::stringstream ss;
    ss << f.rdbuf();
    std::string s = ss.str();
    std::vector<MESH_TO_STEP_PART> parts;
    size_t at = 0;
    // KiCad reads a VRML file without a top-level scale in 0.1 inch units
    const double unit = 2.54;

    while( ( at = s.find( "Shape", at ) ) != std::string::npos )
    {
        MESH_TO_STEP_PART p;
        size_t next = s.find( "Shape", at + 5 );
        std::string shape = s.substr( at, next == std::string::npos ? std::string::npos : next - at );
        size_t d = shape.find( "diffuseColor" );
        if( d != std::string::npos )
            std::sscanf( shape.c_str() + d + 12, "%lf %lf %lf", &p.m_rgb[0], &p.m_rgb[1], &p.m_rgb[2] );
        size_t t = shape.find( "transparency" );
        if( t != std::string::npos )
            std::sscanf( shape.c_str() + t + 12, "%lf", &p.m_transparency );
        size_t end = 0;
        std::vector<double> pts, idx;
        size_t pt = shape.find( "point" ), ci = shape.find( "coordIndex" );
        if( pt != std::string::npos && ci != std::string::npos && numbersAfter( shape, pt, pts, end )
            && numbersAfter( shape, ci, idx, end ) )
        {
            for( double v : pts )
                p.m_positions.push_back( v * unit );
            std::vector<unsigned> poly;
            for( double v : idx )
            {
                if( v < 0 )
                {
                    for( size_t k = 1; k + 1 < poly.size(); ++k )
                    {
                        p.m_triangles.push_back( poly[0] );
                        p.m_triangles.push_back( poly[k] );
                        p.m_triangles.push_back( poly[k + 1] );
                    }
                    poly.clear();
                }
                else
                    poly.push_back( (unsigned) v );
            }
            parts.push_back( p );
        }
        if( next == std::string::npos )
            break;
        at = next;
    }
    return parts;
}

static bool readBox( const std::string& path, double box[6], int& solids )
{
    STEPControl_Reader r;
    if( r.ReadFile( path.c_str() ) != IFSelect_RetDone )
        return false;
    r.TransferRoots();
    TopoDS_Shape s = r.OneShape();
    Bnd_Box b;
    BRepBndLib::AddOptimal( s, b, false, false );
    b.Get( box[0], box[1], box[2], box[3], box[4], box[5] );
    solids = 0;
    for( TopExp_Explorer ex( s, TopAbs_SOLID ); ex.More(); ex.Next() )
        solids++;
    return true;
}

int main( int argc, char** argv )
{
    if( argc < 3 )
        return 2;
    std::vector<MESH_TO_STEP_PART> parts = readFlatVrml( argv[1] );
    MESH_TO_STEP_RESULT res;
    if( !WriteMeshPartsAsStep( parts, argv[2], "model", res ) )
    {
        std::printf( "FAIL convert: %s\n", res.m_error.c_str() );
        return 1;
    }
    double box[6];
    int solids = 0;
    if( !readBox( argv[2], box, solids ) )
    {
        std::printf( "FAIL: the STEP file does not read back\n" );
        return 1;
    }
    std::printf( "parts %zu triangles %d faces %d solids %d open %d readback-solids %d bbox %.3f %.3f %.3f %.3f %.3f %.3f\n",
                 parts.size(), res.m_triangles, res.m_faces, res.m_solids, res.m_shells, solids, box[0], box[1],
                 box[2], box[3], box[4], box[5] );
    if( argc > 3 )
    {
        double ref[6];
        int refSolids = 0;
        if( !readBox( argv[3], ref, refSolids ) )
            return 1;
        double worst = 0;
        for( int i = 0; i < 6; ++i )
            worst = std::max( worst, std::fabs( ref[i] - box[i] ) );
        std::printf( "reference bbox %.3f %.3f %.3f %.3f %.3f %.3f  worst difference %.4f mm\n", ref[0], ref[1],
                     ref[2], ref[3], ref[4], ref[5], worst );
        // Bnd_Box pads by the shape tolerance; 0.05 mm is far below a misplaced model (0.254 / 2.54x)
        if( worst > 0.05 )
            return 1;
    }
    return 0;
}
