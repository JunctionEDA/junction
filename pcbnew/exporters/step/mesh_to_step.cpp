/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include "mesh_to_step.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <map>
#include <tuple>

#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_MakeFace.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_MakeSolid.hxx>
#include <BRepBuilderAPI_Sewing.hxx>
#include <BRepCheck_Shell.hxx>
#include <BRepLib.hxx>
#include <BRep_Builder.hxx>
#include <Bnd_Box.hxx>
#include <IFSelect_ReturnStatus.hxx>
#include <Interface_Static.hxx>
#include <Quantity_Color.hxx>
#include <Quantity_ColorRGBA.hxx>
#include <STEPCAFControl_Writer.hxx>
#include <ShapeFix_Solid.hxx>
#include <ShapeUpgrade_UnifySameDomain.hxx>
#include <Standard_Failure.hxx>
#include <TCollection_ExtendedString.hxx>
#include <TDF_Label.hxx>
#include <TDataStd_Name.hxx>
#include <TDocStd_Document.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Compound.hxx>
#include <TopoDS_Shell.hxx>
#include <TopoDS_Solid.hxx>
#include <XCAFApp_Application.hxx>
#include <XCAFDoc_ColorTool.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>
#include <gp_Pnt.hxx>
#include <gp_Vec.hxx>

namespace
{

/// Vertices closer than this (mm) are the same vertex: VRML exporters repeat a corner per face.
constexpr double WELD_MM = 1e-5;

/// A triangle smaller than this (mm²) has no direction and is left out.
constexpr double MIN_AREA_MM2 = 1e-10;

/// The sewing tolerance (mm): facets of one surface meet exactly once welded, so this only has
/// to close the rounding a mesh exporter leaves behind.
constexpr double SEW_MM = 1e-4;


/// One part's welded triangles: each vertex once, each triangle as three indices into them.
struct WELDED
{
    std::vector<gp_Pnt>                       pts;
    std::vector<std::array<unsigned int, 3>>  tris;
};


WELDED weld( const MESH_TO_STEP_PART& aPart )
{
    WELDED out;
    const size_t n = aPart.m_positions.size() / 3;
    std::vector<unsigned int> remap( n, 0 );
    std::map<std::tuple<long long, long long, long long>, unsigned int> seen;

    for( size_t i = 0; i < n; ++i )
    {
        const double x = aPart.m_positions[3 * i], y = aPart.m_positions[3 * i + 1],
                     z = aPart.m_positions[3 * i + 2];
        auto key = std::make_tuple( std::llround( x / WELD_MM ), std::llround( y / WELD_MM ),
                                    std::llround( z / WELD_MM ) );
        auto it = seen.find( key );

        if( it == seen.end() )
        {
            it = seen.emplace( key, (unsigned int) out.pts.size() ).first;
            out.pts.emplace_back( x, y, z );
        }

        remap[i] = it->second;
    }

    std::map<std::array<unsigned int, 3>, bool> dup;

    for( size_t t = 0; t + 2 < aPart.m_triangles.size(); t += 3 )
    {
        const unsigned int a = aPart.m_triangles[t], b = aPart.m_triangles[t + 1],
                           c = aPart.m_triangles[t + 2];

        if( a >= n || b >= n || c >= n )
            continue;

        std::array<unsigned int, 3> tri = { remap[a], remap[b], remap[c] };

        if( tri[0] == tri[1] || tri[1] == tri[2] || tri[0] == tri[2] )
            continue;

        const gp_Vec u( out.pts[tri[0]], out.pts[tri[1]] ), v( out.pts[tri[0]], out.pts[tri[2]] );

        if( u.Crossed( v ).Magnitude() * 0.5 < MIN_AREA_MM2 )
            continue;

        // the same triangle twice (both windings, as two-sided VRML faces often are) is one face
        std::array<unsigned int, 3> sorted = tri;
        std::sort( sorted.begin(), sorted.end() );

        if( dup.emplace( sorted, true ).second )
            out.tris.push_back( tri );
    }

    return out;
}


/// The faceted shape of one part: its triangles sewn into shells, closed shells as solids,
/// coplanar facets merged.  Null when the part has no usable triangle.
TopoDS_Shape partShape( const WELDED& aMesh, MESH_TO_STEP_RESULT& aResult )
{
    if( aMesh.tris.empty() )
        return TopoDS_Shape();

    BRepBuilderAPI_Sewing sew( SEW_MM, true, true, true, false );
    int                   added = 0;

    for( const std::array<unsigned int, 3>& t : aMesh.tris )
    {
        BRepBuilderAPI_MakePolygon poly( aMesh.pts[t[0]], aMesh.pts[t[1]], aMesh.pts[t[2]], true );

        if( !poly.IsDone() )
            continue;

        BRepBuilderAPI_MakeFace face( poly.Wire(), true );

        if( !face.IsDone() )
            continue;

        sew.Add( face.Face() );
        added++;
    }

    if( !added )
        return TopoDS_Shape();

    aResult.m_triangles += added;
    sew.Perform();
    TopoDS_Shape sewn = sew.SewedShape();

    BRep_Builder    bld;
    TopoDS_Compound comp;
    bld.MakeCompound( comp );
    int pieces = 0;

    // closed shells become solids; everything else (open shells, a lone face) is kept as it is
    for( TopExp_Explorer ex( sewn, TopAbs_SHELL ); ex.More(); ex.Next() )
    {
        const TopoDS_Shell& shell = TopoDS::Shell( ex.Current() );
        BRepCheck_Shell     check( shell );

        if( check.Closed() == BRepCheck_NoError )
        {
            BRepBuilderAPI_MakeSolid mk( shell );

            if( mk.IsDone() )
            {
                ShapeFix_Solid fix( mk.Solid() );
                fix.Perform();
                bld.Add( comp, fix.Solid() );
                aResult.m_solids++;
                pieces++;
                continue;
            }
        }

        bld.Add( comp, shell );
        aResult.m_shells++;
        pieces++;
    }

    for( TopExp_Explorer ex( sewn, TopAbs_FACE, TopAbs_SHELL ); ex.More(); ex.Next() )
    {
        bld.Add( comp, ex.Current() );
        pieces++;
    }

    if( !pieces )
        return TopoDS_Shape();

    // a flat side read as hundreds of triangles is one face again; a curved one keeps its facets
    try
    {
        ShapeUpgrade_UnifySameDomain unify( comp, true, true, false );
        unify.SetLinearTolerance( SEW_MM );
        unify.SetAngularTolerance( 1e-6 );
        unify.Build();

        if( !unify.Shape().IsNull() )
            return unify.Shape();
    }
    catch( const Standard_Failure& )
    {
        // the facets as they are are still the right shape
    }

    return comp;
}

} // namespace


bool WriteMeshPartsAsStep( const std::vector<MESH_TO_STEP_PART>& aParts, const std::string& aOutPath,
                           const std::string& aProductName, MESH_TO_STEP_RESULT& aResult )
{
    aResult = MESH_TO_STEP_RESULT();

    try
    {
        Handle( XCAFApp_Application ) app = XCAFApp_Application::GetApplication();
        Handle( TDocStd_Document ) doc;
        app->NewDocument( "MDTV-XCAF", doc );

        Handle( XCAFDoc_ShapeTool ) shapes = XCAFDoc_DocumentTool::ShapeTool( doc->Main() );
        Handle( XCAFDoc_ColorTool ) colors = XCAFDoc_DocumentTool::ColorTool( doc->Main() );

        TDF_Label top = shapes->NewShape();
        TDataStd_Name::Set( top, TCollection_ExtendedString( aProductName.c_str(), true ) );

        Bnd_Box box;
        int     index = 0;

        for( const MESH_TO_STEP_PART& part : aParts )
        {
            index++;
            TopoDS_Shape shape = partShape( weld( part ), aResult );

            if( shape.IsNull() )
                continue;

            BRepBndLib::Add( shape, box );

            for( TopExp_Explorer ex( shape, TopAbs_FACE ); ex.More(); ex.Next() )
                aResult.m_faces++;

            TDF_Label label = shapes->AddShape( shape, false );
            std::string name = part.m_name.empty() ? aProductName + "_" + std::to_string( index )
                                                   : part.m_name;
            TDataStd_Name::Set( label, TCollection_ExtendedString( name.c_str(), true ) );

            Quantity_Color c( std::clamp( part.m_rgb[0], 0.0, 1.0 ), std::clamp( part.m_rgb[1], 0.0, 1.0 ),
                              std::clamp( part.m_rgb[2], 0.0, 1.0 ), Quantity_TOC_sRGB );
            Quantity_ColorRGBA rgba( c, (float) ( 1.0 - std::clamp( part.m_transparency, 0.0, 1.0 ) ) );
            colors->SetColor( label, rgba, XCAFDoc_ColorSurf );
            colors->SetColor( label, rgba, XCAFDoc_ColorGen );

            shapes->AddComponent( top, label, TopLoc_Location() );
        }

        if( !aResult.m_faces )
        {
            aResult.m_error = "the model has no triangles to convert";
            return false;
        }

        shapes->UpdateAssemblies();

        if( !box.IsVoid() )
            box.Get( aResult.m_bbox[0], aResult.m_bbox[1], aResult.m_bbox[2], aResult.m_bbox[3],
                     aResult.m_bbox[4], aResult.m_bbox[5] );

        // the writer sets its defaults when it is made: these come after it
        STEPCAFControl_Writer writer;
        Interface_Static::SetCVal( "write.step.schema", "AP214IS" );
        Interface_Static::SetCVal( "write.step.unit", "MM" );
        // facets are planes: their edges need no second, 2D copy on each face
        // (a process setting: the board's own STEP export wants them, so it is put back below)
        const int surfaceCurves = Interface_Static::IVal( "write.surfacecurve.mode" );
        Interface_Static::SetIVal( "write.surfacecurve.mode", 0 );
        Interface_Static::SetCVal( "write.step.product.name", aProductName.c_str() );

        writer.SetColorMode( true );
        writer.SetNameMode( true );

        const bool transferred = writer.Transfer( doc, STEPControl_AsIs );
        Interface_Static::SetIVal( "write.surfacecurve.mode", surfaceCurves );

        if( !transferred )
        {
            aResult.m_error = "the shape could not be written as STEP";
            return false;
        }

        if( writer.Write( aOutPath.c_str() ) != IFSelect_RetDone )
        {
            aResult.m_error = "the STEP file could not be written to " + aOutPath;
            return false;
        }

        app->Close( doc );
        return true;
    }
    catch( const Standard_Failure& e )
    {
        aResult.m_error = std::string( "OpenCascade: " )
                          + ( e.GetMessageString() ? e.GetMessageString() : "error" );
        return false;
    }
}


#ifndef MESH_TO_STEP_CORE_ONLY

#include <3d_cache/3d_cache.h>
#include <plugins/3dapi/c3dmodel.h>
#include <wx/filename.h>


bool ConvertModelToStep( S3D_CACHE* aCache, const wxString& aModelFile, const wxString& aOutFile,
                         MESH_TO_STEP_RESULT& aResult )
{
    aResult = MESH_TO_STEP_RESULT();

    if( !aCache )
    {
        aResult.m_error = "no 3D model reader";
        return false;
    }

    wxFileName fn( aModelFile );
    S3DMODEL*  model = aCache->GetModel( fn.GetFullPath(), fn.GetPath(), {} );

    if( !model || !model->m_Meshes || !model->m_MeshesSize )
    {
        aResult.m_error = "the model could not be read: " + std::string( fn.GetFullName().utf8_str() );
        return false;
    }

    std::vector<MESH_TO_STEP_PART> parts;

    for( unsigned int m = 0; m < model->m_MeshesSize; ++m )
    {
        const SMESH& mesh = model->m_Meshes[m];

        if( !mesh.m_Positions || !mesh.m_FaceIdx || mesh.m_FaceIdxSize < 3 )
            continue;

        MESH_TO_STEP_PART& part = parts.emplace_back();
        part.m_positions.reserve( mesh.m_VertexSize * 3 );

        for( unsigned int v = 0; v < mesh.m_VertexSize; ++v )
        {
            part.m_positions.push_back( mesh.m_Positions[v].x );
            part.m_positions.push_back( mesh.m_Positions[v].y );
            part.m_positions.push_back( mesh.m_Positions[v].z );
        }

        for( unsigned int i = 0; i + 2 < mesh.m_FaceIdxSize; i += 3 )
        {
            if( !IsTriangleInRange( mesh.m_FaceIdx, i, mesh.m_VertexSize ) )
                continue;

            part.m_triangles.push_back( mesh.m_FaceIdx[i] );
            part.m_triangles.push_back( mesh.m_FaceIdx[i + 1] );
            part.m_triangles.push_back( mesh.m_FaceIdx[i + 2] );
        }

        if( mesh.m_MaterialIdx < model->m_MaterialsSize && model->m_Materials )
        {
            const SMATERIAL& mat = model->m_Materials[mesh.m_MaterialIdx];
            part.m_rgb[0] = mat.m_Diffuse.r;
            part.m_rgb[1] = mat.m_Diffuse.g;
            part.m_rgb[2] = mat.m_Diffuse.b;
            part.m_transparency = mat.m_Transparency;
        }
    }

    return WriteMeshPartsAsStep( parts, std::string( aOutFile.utf8_str() ),
                                 std::string( fn.GetName().utf8_str() ), aResult );
}

#endif
