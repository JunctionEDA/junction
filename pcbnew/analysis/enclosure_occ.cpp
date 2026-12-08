/*
 * This program source code file is part of Junction, a KiCad fork.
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
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#include "enclosure_occ.h"

#include <cmath>

#include <BRepAlgoAPI_Cut.hxx>
#include <BRepAlgoAPI_Fuse.hxx>
#include <BRepBuilderAPI_MakeFace.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_Transform.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRepPrimAPI_MakeCylinder.hxx>
#include <BRepPrimAPI_MakePrism.hxx>
#include <IFSelect_ReturnStatus.hxx>
#include <Interface_Static.hxx>
#include <STEPCAFControl_Writer.hxx>
#include <ShapeUpgrade_UnifySameDomain.hxx>
#include <StlAPI_Writer.hxx>
#include <Standard_Failure.hxx>
#include <TDataStd_Name.hxx>
#include <TDocStd_Document.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Shape.hxx>
#include <TopoDS_Wire.hxx>
#include <XCAFApp_Application.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>
#include <gp_Ax2.hxx>
#include <gp_Trsf.hxx>
#include <gp_Vec.hxx>

namespace ANALYSIS
{

namespace
{

TopoDS_Wire wireOf( const std::vector<EPT>& pts, double z )
{
    BRepBuilderAPI_MakePolygon poly;

    for( const EPT& p : pts )
        poly.Add( gp_Pnt( p[0], -p[1], z ) );

    poly.Close();
    return poly.Wire();
}

TopoDS_Shape solidOf( const ENCLOSURE_SHAPE& s )
{
    double h = s.z1 - s.z0;

    if( s.type == "cylinder" )
        return BRepPrimAPI_MakeCylinder( gp_Ax2( gp_Pnt( s.x, -s.y, s.z0 ), gp_Dir( 0, 0, 1 ) ), s.r, h ).Shape();

    BRepBuilderAPI_MakeFace face( wireOf( s.pts, s.z0 ), true );

    for( const std::vector<EPT>& hole : s.holes )
    {
        TopoDS_Wire w = wireOf( hole, s.z0 );
        // an inner wire runs the other way round from the outer one
        face.Add( TopoDS::Wire( w.Reversed() ) );
    }

    return BRepPrimAPI_MakePrism( face.Face(), gp_Vec( 0, 0, h ) ).Shape();
}

TopoDS_Shape bodyOf( const ENCLOSURE_BODY& b )
{
    TopoDS_Shape shape;
    bool         have = false;

    for( const ENCLOSURE_OP& op : b.ops )
    {
        if( op.shape.z1 <= op.shape.z0 )
            continue;

        TopoDS_Shape tool = solidOf( op.shape );

        if( !have )
        {
            if( op.add )
            {
                shape = tool;
                have = true;
            }

            continue;
        }

        if( op.add )
            shape = BRepAlgoAPI_Fuse( shape, tool ).Shape();
        else
            shape = BRepAlgoAPI_Cut( shape, tool ).Shape();
    }

    if( have )
    {
        ShapeUpgrade_UnifySameDomain unify( shape, true, true, false );
        unify.Build();
        shape = unify.Shape();
    }

    return shape;
}

} // namespace


std::string WriteEnclosureStep( const ENCLOSURE_PLAN& aPlan, const std::string& aPath )
{
    if( !aPlan.ok )
        return aPlan.error;

    try
    {
        Handle( XCAFApp_Application ) app = XCAFApp_Application::GetApplication();
        Handle( TDocStd_Document ) doc;
        app->NewDocument( "MDTV-XCAF", doc );
        Handle( XCAFDoc_ShapeTool ) tool = XCAFDoc_DocumentTool::ShapeTool( doc->Main() );

        for( const ENCLOSURE_BODY& b : aPlan.bodies )
        {
            TopoDS_Shape s = bodyOf( b );

            if( s.IsNull() )
                continue;

            TDF_Label label = tool->AddShape( s, false );
            TDataStd_Name::Set( label, TCollection_ExtendedString( b.name.c_str() ) );
        }

        Interface_Static::SetCVal( "write.step.schema", "AP214IS" );
        Interface_Static::SetCVal( "write.step.unit", "MM" );
        STEPCAFControl_Writer writer;
        writer.SetNameMode( true );

        if( !writer.Transfer( doc, STEPControl_AsIs ) )
            return "The enclosure could not be turned into STEP.";

        if( writer.Write( aPath.c_str() ) != IFSelect_RetDone )
            return "The STEP file could not be written.";
    }
    catch( const Standard_Failure& e )
    {
        return std::string( "OpenCASCADE failed: " ) + ( e.GetMessageString() ? e.GetMessageString() : "" );
    }

    return "";
}


std::string WriteEnclosureStl( const ENCLOSURE_PLAN& aPlan, const std::string& aPath, bool aPrintable,
                               std::vector<std::string>& aWritten )
{
    if( !aPlan.ok )
        return aPlan.error;

    std::string stem = aPath, ext = ".stl";
    size_t      dot = aPath.find_last_of( '.' ), slash = aPath.find_last_of( "/\\" );

    if( dot != std::string::npos && ( slash == std::string::npos || dot > slash ) )
    {
        stem = aPath.substr( 0, dot );
        ext = aPath.substr( dot );
    }

    try
    {
        for( const ENCLOSURE_BODY& b : aPlan.bodies )
        {
            TopoDS_Shape s = bodyOf( b );

            if( s.IsNull() )
                continue;

            if( aPrintable && b.name == "Lid" )
            {
                // top down on the plate, its top at z = 0
                gp_Trsf flip;
                flip.SetRotation( gp_Ax1( gp_Pnt( 0, 0, 0 ), gp_Dir( 1, 0, 0 ) ), M_PI );
                gp_Trsf lift;
                lift.SetTranslation( gp_Vec( 0, 0, aPlan.top ) );
                s = BRepBuilderAPI_Transform( s, lift * flip, true ).Shape();
            }
            else if( aPrintable )
            {
                gp_Trsf lift;
                lift.SetTranslation( gp_Vec( 0, 0, -aPlan.bottom ) );
                s = BRepBuilderAPI_Transform( s, lift, true ).Shape();
            }

            BRepMesh_IncrementalMesh mesh( s, 0.02, false, 0.2, true );
            std::string              name = b.name;

            for( char& c : name )
                c = (char) std::tolower( (unsigned char) c );

            std::string file = stem + "-" + name + ext;
            StlAPI_Writer writer;
            writer.ASCIIMode() = false;

            if( !writer.Write( s, file.c_str() ) )
                return "The STL file " + file + " could not be written.";

            aWritten.push_back( file );
        }
    }
    catch( const Standard_Failure& e )
    {
        return std::string( "OpenCASCADE failed: " ) + ( e.GetMessageString() ? e.GetMessageString() : "" );
    }

    return "";
}

} // namespace ANALYSIS
