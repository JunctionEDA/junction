/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2026 Junction contributors.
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
#include <gerber_to_board.h>
#include <gerber_file_image.h>
#include <excellon_image.h>
#include <gerber_file_image_list.h>
#include <gerber_to_png.h>
#include <X2_gerber_attributes.h>
#include <lset.h>
#include <lseq.h>
#include <layer_ids.h>
#include <wx/filename.h>
#include <wx/textfile.h>
#include <wx/regex.h>
#include <wx/intl.h>
#include <algorithm>
#include <cmath>


namespace
{

int innerLayer( int aInner )
{
    return In1_Cu + 2 * ( aInner - 1 );
}


/// A layer name as KiCad writes it ("F.Cu", "In2.Cu", "Edge.Cuts", ...) or "drill" / "skip".
int layerFromName( const wxString& aName, int* aInner )
{
    wxString n = aName.Lower();

    if( n == wxS( "drill" ) )
        return UNDEFINED_LAYER;

    if( n == wxS( "skip" ) )
        return UNSELECTED_LAYER;

    wxRegEx inner( wxS( "^in([0-9]+)[._]cu$" ) );

    if( inner.Matches( n ) )
    {
        long v = 0;
        inner.GetMatch( n, 1 ).ToLong( &v );
        *aInner = (int) v;
        return innerLayer( (int) v );
    }

    wxString dotted = n;
    dotted.Replace( wxS( "_" ), wxS( "." ) );

    for( PCB_LAYER_ID layer : LSET::AllLayersMask().Seq() )
    {
        wxString name = LSET::Name( layer ).Lower();

        if( name == n || name == dotted )
            return layer;
    }

    return UNSELECTED_LAYER;
}

} // namespace


int GuessGerberLayer( GERBER_FILE_IMAGE* aImage, const wxString& aPath, int* aInner )
{
    *aInner = 0;

    if( dynamic_cast<EXCELLON_IMAGE*>( aImage ) )
        return UNDEFINED_LAYER;

    // 1. the X2 file function (%TF.FileFunction,...%), which says what the file is
    if( aImage && aImage->m_IsX2_file && aImage->m_FileFunction )
    {
        X2_ATTRIBUTE_FILEFUNCTION* ff = aImage->m_FileFunction;
        const wxString             type = ff->GetFileType();
        const wxString             side = ff->GetBrdLayerSide();
        const bool                 top = side.IsSameAs( wxS( "Top" ), false );
        const bool                 bot = side.IsSameAs( wxS( "Bot" ), false );

        if( ff->IsCopper() )
        {
            if( top )
                return F_Cu;

            if( bot )
                return B_Cu;

            long n = 0;
            wxString id = ff->GetBrdLayerId();   // "L3"

            if( id.Len() > 1 && id.Mid( 1 ).ToLong( &n ) && n > 1 )
            {
                *aInner = (int) n - 1;
                return innerLayer( *aInner );
            }
        }
        else if( ff->IsDrillFile() || type.IsSameAs( wxS( "Plated" ), false )
                 || type.IsSameAs( wxS( "NonPlated" ), false ) )
        {
            return UNDEFINED_LAYER;
        }
        else if( type.IsSameAs( wxS( "Legend" ), false ) )
        {
            return bot ? B_SilkS : F_SilkS;
        }
        else if( type.IsSameAs( wxS( "Soldermask" ), false ) )
        {
            return bot ? B_Mask : F_Mask;
        }
        else if( type.IsSameAs( wxS( "Paste" ), false ) )
        {
            return bot ? B_Paste : F_Paste;
        }
        else if( type.IsSameAs( wxS( "Profile" ), false ) )
        {
            return Edge_Cuts;
        }
        else if( type.IsSameAs( wxS( "AssemblyDrawing" ), false ) )
        {
            return bot ? B_Fab : F_Fab;
        }
    }

    wxFileName fn( aPath );
    wxString   name = fn.GetName().Lower();
    wxString   ext = fn.GetExt().Lower();

    // 2. KiCad's own plot names: <board>-F_Cu.gbr, <board>-In2_Cu.g3, <board>-Edge_Cuts.gm1, ...
    struct KNOWN { const wchar_t* suffix; int layer; };
    static const KNOWN kicad[] = {
        { L"-f_cu", F_Cu }, { L"-b_cu", B_Cu }, { L"-f_silkscreen", F_SilkS }, { L"-b_silkscreen", B_SilkS },
        { L"-f_silks", F_SilkS }, { L"-b_silks", B_SilkS }, { L"-f_mask", F_Mask }, { L"-b_mask", B_Mask },
        { L"-f_paste", F_Paste }, { L"-b_paste", B_Paste }, { L"-edge_cuts", Edge_Cuts }, { L"-f_fab", F_Fab },
        { L"-b_fab", B_Fab }, { L"-f_courtyard", F_CrtYd }, { L"-b_courtyard", B_CrtYd },
        { L"-dwgs_user", Dwgs_User }, { L"-cmts_user", Cmts_User }, { L"-user_drawings", Dwgs_User },
    };

    for( const KNOWN& k : kicad )
    {
        if( name.EndsWith( k.suffix ) )
            return k.layer;
    }

    wxRegEx kinner( wxS( "-in([0-9]+)_cu$" ) );

    if( kinner.Matches( name ) )
    {
        long n = 0;
        kinner.GetMatch( name, 1 ).ToLong( &n );
        *aInner = (int) n;
        return innerLayer( *aInner );
    }

    // 3. Protel / Altium extensions (also what most fabs and other tools use)
    struct EXT { const wchar_t* ext; int layer; };
    static const EXT exts[] = {
        { L"gtl", F_Cu }, { L"gbl", B_Cu }, { L"gto", F_SilkS }, { L"gbo", B_SilkS }, { L"gts", F_Mask },
        { L"gbs", B_Mask }, { L"gtp", F_Paste }, { L"gbp", B_Paste }, { L"gko", Edge_Cuts }, { L"gm1", Edge_Cuts },
        { L"gml", Edge_Cuts }, { L"gm", Edge_Cuts }, { L"gbr_outline", Edge_Cuts }, { L"drl", UNDEFINED_LAYER },
        { L"xln", UNDEFINED_LAYER }, { L"exc", UNDEFINED_LAYER },
    };

    for( const EXT& e : exts )
    {
        if( ext == e.ext )
            return e.layer;
    }

    wxRegEx pinner( wxS( "^g(l)?([0-9]+)$" ) );   // .g1 / .gl2 ...: mid layers

    if( pinner.Matches( ext ) )
    {
        long n = 0;
        pinner.GetMatch( ext, 2 ).ToLong( &n );

        if( n >= 1 && n <= 30 )
        {
            *aInner = (int) n;
            return innerLayer( *aInner );
        }
    }

    // 4. a few common words in the name
    if( name.Contains( wxS( "outline" ) ) || name.Contains( wxS( "edge" ) ) || name.Contains( wxS( "profile" ) ) )
        return Edge_Cuts;

    return UNSELECTED_LAYER;
}


bool ReadIpcD356( const wxString& aPath, std::vector<IPC356_POINT>& aPoints, wxString* aError )
{
    wxTextFile file;

    if( !file.Open( aPath ) )
    {
        if( aError )
            *aError = wxString::Format( _( "Cannot read netlist '%s'." ), aPath );

        return false;
    }

    // P  UNITS CUST 0: inches, 0.0001 in; CUST 1 / SI: millimetres, 0.001 mm; CUST 2: inches, 0.0001 in
    double   unitMm = 0.00254;
    wxRegEx  xy( wxS( "X([+-]?[0-9]+)Y([+-]?[0-9]+)" ) );

    for( wxString line = file.GetFirstLine(); !file.Eof(); line = file.GetNextLine() )
    {
        if( line.StartsWith( wxS( "P" ) ) && line.Upper().Contains( wxS( "UNITS" ) ) )
        {
            wxString u = line.Upper();

            if( u.Contains( wxS( "CUST 1" ) ) || u.Contains( wxS( "SI" ) ) )
                unitMm = 0.001;
            else
                unitMm = 0.00254;

            continue;
        }

        if( line.Len() < 40 )
            continue;

        wxString type = line.Left( 3 );

        if( type != wxS( "317" ) && type != wxS( "327" ) && type != wxS( "367" ) )
            continue;

        wxString net = line.Mid( 3, 14 ).Strip( wxString::both );

        if( net.IsEmpty() || net.IsSameAs( wxS( "N/C" ), false ) )
            continue;

        // X and Y from column 38 on (the access code and feature size use other letters)
        wxString rest = line.Mid( 37 );

        if( !xy.Matches( rest ) )
            continue;

        long x = 0, y = 0;
        xy.GetMatch( rest, 1 ).ToLong( &x );
        xy.GetMatch( rest, 2 ).ToLong( &y );

        IPC356_POINT pt;
        pt.m_Net = net;
        pt.m_Pos = VECTOR2I( gerbIUScale.mmToIU( x * unitMm ), gerbIUScale.mmToIU( y * unitMm ) );

        // access side, columns 32-34: A00 both, A01 top, A02 and up the bottom (or an inner layer)
        wxString access = line.Mid( 31, 3 );
        long     side = 0;

        if( access.StartsWith( wxS( "A" ) ) && access.Mid( 1 ).ToLong( &side ) )
            pt.m_Side = side == 0 ? 0 : side == 1 ? 1 : 2;

        if( type == wxS( "317" ) )
            pt.m_Side = 0;   // a through hole reaches every layer

        aPoints.push_back( pt );
    }

    return true;
}


bool ConvertGerbersToBoard( const std::vector<wxString>& aFiles, const wxString& aNetlist,
                            const std::vector<wxString>& aLayerOverrides, const wxString& aOutput,
                            GERBER_TO_BOARD_RESULT& aResult, wxString* aError )
{
    GERBER_FILE_IMAGE_LIST images;
    std::vector<int>       layers( GERBER_DRAWLAYERS_COUNT, UNSELECTED_LAYER );
    std::vector<int>       inners( GERBER_DRAWLAYERS_COUNT, 0 );
    int                    maxInner = 0;

    for( const wxString& path : aFiles )
    {
        GERBER_TO_BOARD_FILE entry;
        entry.m_File = wxFileName( path ).GetFullName();

        wxString                           msg;
        wxArrayString                      warnings;
        std::unique_ptr<GERBER_FILE_IMAGE> image = LoadGerberOrExcellon( path, &msg, &warnings );

        if( !image )
        {
            entry.m_Message = msg.IsEmpty() ? _( "Not a Gerber or Excellon file." ) : msg;
            aResult.m_Files.push_back( entry );
            continue;
        }

        int inner = 0;
        int layer = GuessGerberLayer( image.get(), path, &inner );

        for( const wxString& o : aLayerOverrides )
        {
            wxString file = o.BeforeLast( '=' ), name = o.AfterLast( '=' );

            if( file.IsSameAs( entry.m_File, false ) )
            {
                inner = 0;
                layer = layerFromName( name, &inner );
            }
        }

        if( layer == UNSELECTED_LAYER )
        {
            entry.m_Message = _( "Could not tell which layer this file is; give it one." );
            aResult.m_Files.push_back( entry );
            continue;
        }

        int idx = images.AddGbrImage( image.get(), -1 );

        if( idx < 0 )
        {
            entry.m_Message = _( "Too many files." );
            aResult.m_Files.push_back( entry );
            continue;
        }

        image.release();
        layers[idx] = layer;
        inners[idx] = inner;
        maxInner = std::max( maxInner, inner );

        if( !warnings.IsEmpty() )
            entry.m_Message = warnings[0];

        entry.m_Layer = wxString::Format( wxS( "#%d" ), idx );   // named below, once inner layers are known
        aResult.m_Files.push_back( entry );
    }

    aResult.m_CopperLayers = 2 + maxInner;

    bool any = false;

    for( GERBER_TO_BOARD_FILE& entry : aResult.m_Files )
    {
        long idx = -1;

        if( !entry.m_Layer.StartsWith( wxS( "#" ) ) || !entry.m_Layer.Mid( 1 ).ToLong( &idx ) )
            continue;

        int layer = layers[idx];
        entry.m_Layer = layer == UNDEFINED_LAYER ? wxString( wxS( "drill" ) ) : LSET::Name( PCB_LAYER_ID( layer ) );
        any = any || layer != UNDEFINED_LAYER;
    }

    if( !any )
    {
        if( aError )
            *aError = _( "None of the files is a Gerber layer of a board." );

        return false;
    }

    if( !wxFileName( aOutput ).IsDirWritable() )
    {
        if( aError )
            *aError = wxString::Format( _( "Cannot write '%s'." ), aOutput );

        return false;
    }

    GBR_TO_PCB_EXPORTER exporter( &images, nullptr, aOutput );

    if( !aNetlist.IsEmpty() )
    {
        std::vector<IPC356_POINT> points;

        if( !ReadIpcD356( aNetlist, points, aError ) )
            return false;

        exporter.SetNetlist( points );
    }

    if( !exporter.ExportPcb( layers.data(), aResult.m_CopperLayers ) )
    {
        if( aError )
            *aError = wxString::Format( _( "Failed to create file '%s'." ), aOutput );

        return false;
    }

    aResult.m_Nets = (int) exporter.GetNetNames().size() - 1;
    aResult.m_NetConflicts = exporter.GetNetConflicts();
    aResult.m_UnplacedTestPoints = exporter.GetUnplacedPoints();
    return true;
}
