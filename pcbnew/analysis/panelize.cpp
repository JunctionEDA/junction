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

#include "panelize.h"
#include "board_physics.h"   // ANALYSIS_ERROR
#include "bus_tune.h"        // CopyBoard

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <set>
#include <sstream>

#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <geometry/shape_poly_set.h>
#include <geometry/shape_arc.h>
#include <geometry/shape_segment.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_dimension.h>
#include <pcb_group.h>
#include <pcb_shape.h>
#include <pcb_text.h>
#include <pcb_track.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr_parser.h>
#include <richio.h>
#include <zone.h>

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

constexpr double EPS = 1e-3;   // mm

int    iu( double aMm ) { return pcbIUScale.mmToIU( aMm ); }
double mm( int aIu ) { return pcbIUScale.IUTomm( aIu ); }
double r6( double v ) { return std::round( v * 1e6 ) / 1e6; }

std::string fmt( double v, int aDigits = 2 )
{
    std::ostringstream s;
    s.setf( std::ios::fixed );
    s.precision( aDigits );
    s << v;
    std::string t = s.str();

    while( t.find( '.' ) != std::string::npos && ( t.back() == '0' || t.back() == '.' ) )
    {
        bool dot = t.back() == '.';
        t.pop_back();

        if( dot )
            break;
    }

    return t;
}


struct BOX
{
    double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    double w() const { return x1 - x0; }
    double h() const { return y1 - y0; }
};


void freeBoard( BOARD* aBoard )
{
    if( aBoard )
    {
        aBoard->ClearProject();
        delete aBoard;
    }
}


/// The outline's box: the Edge.Cuts outline as KiCad builds it, else the drawings on Edge.Cuts.
bool outlineBox( const BOARD* aBoard, BOX& aBox, bool& aRectangular )
{
    SHAPE_POLY_SET outline;
    aRectangular = true;

    if( const_cast<BOARD*>( aBoard )->GetBoardPolygonOutlines( outline, false ) && outline.OutlineCount() > 0 )
    {
        BOX2I b = outline.BBox();
        aBox = { mm( b.GetLeft() ), mm( b.GetTop() ), mm( b.GetRight() ), mm( b.GetBottom() ) };
    }
    else
    {
        bool any = false;
        BOX2I b;

        for( BOARD_ITEM* item : aBoard->Drawings() )
        {
            if( item->GetLayer() != Edge_Cuts || item->Type() != PCB_SHAPE_T )
                continue;

            PCB_SHAPE* s = static_cast<PCB_SHAPE*>( item );
            BOX2I      sb = s->GetBoundingBox();
            sb.Inflate( -s->GetWidth() / 2 );

            if( !any )
                b = sb;
            else
                b.Merge( sb );

            any = true;
        }

        if( !any )
            return false;

        aBox = { mm( b.GetLeft() ), mm( b.GetTop() ), mm( b.GetRight() ), mm( b.GetBottom() ) };
    }

    for( BOARD_ITEM* item : aBoard->Drawings() )
    {
        if( item->GetLayer() != Edge_Cuts || item->Type() != PCB_SHAPE_T )
            continue;

        SHAPE_T t = static_cast<PCB_SHAPE*>( item )->GetShape();

        if( t != SHAPE_T::SEGMENT && t != SHAPE_T::RECTANGLE )
            aRectangular = false;
        else if( t == SHAPE_T::RECTANGLE && static_cast<PCB_SHAPE*>( item )->GetCornerRadius() > 0 )
            aRectangular = false;
    }

    return aBox.w() > 0 && aBox.h() > 0;
}


PCB_SHAPE* edgeLine( BOARD* aPanel, double x0, double y0, double x1, double y1, double aWidth = 0.05,
                     PCB_LAYER_ID aLayer = Edge_Cuts )
{
    PCB_SHAPE* s = new PCB_SHAPE( aPanel, SHAPE_T::SEGMENT );
    s->SetStart( VECTOR2I( iu( x0 ), iu( y0 ) ) );
    s->SetEnd( VECTOR2I( iu( x1 ), iu( y1 ) ) );
    s->SetStroke( STROKE_PARAMS( iu( aWidth ), LINE_STYLE::SOLID ) );
    s->SetLayer( aLayer );
    return s;
}


/// A rectangle on Edge.Cuts as four lines, so its sides can be broken for tabs.
void rectToLines( BOARD* aPanel, PCB_SHAPE* aRect, std::vector<PCB_SHAPE*>& aOut )
{
    double x0 = mm( aRect->GetStart().x ), y0 = mm( aRect->GetStart().y );
    double x1 = mm( aRect->GetEnd().x ), y1 = mm( aRect->GetEnd().y );
    double w = mm( aRect->GetWidth() );

    aOut.push_back( edgeLine( aPanel, x0, y0, x1, y0, w ) );
    aOut.push_back( edgeLine( aPanel, x1, y0, x1, y1, w ) );
    aOut.push_back( edgeLine( aPanel, x1, y1, x0, y1, w ) );
    aOut.push_back( edgeLine( aPanel, x0, y1, x0, y0, w ) );
}


/// True when a straight outline line on x = c (vertical) or y = c covers [t0, t1]: cutGap would succeed.
bool canCut( const std::vector<PCB_SHAPE*>& aLines, bool aVertical, double c, double t0, double t1 )
{
    for( const PCB_SHAPE* s : aLines )
    {
        if( s->GetShape() != SHAPE_T::SEGMENT )
            continue;

        double sx0 = mm( s->GetStart().x ), sy0 = mm( s->GetStart().y );
        double sx1 = mm( s->GetEnd().x ), sy1 = mm( s->GetEnd().y );

        if( aVertical ? ( std::abs( sx0 - c ) > EPS || std::abs( sx1 - c ) > EPS )
                      : ( std::abs( sy0 - c ) > EPS || std::abs( sy1 - c ) > EPS ) )
            continue;

        double a = aVertical ? sy0 : sx0, b = aVertical ? sy1 : sx1;

        if( std::min( a, b ) <= t0 + EPS && std::max( a, b ) >= t1 - EPS )
            return true;
    }

    return false;
}


/// Cut [t0, t1] out of the straight outline line lying on x = c (vertical) or y = c: false when none covers it.
bool cutGap( BOARD* aPanel, std::vector<PCB_SHAPE*>& aLines, bool aVertical, double c, double t0, double t1 )
{
    for( size_t i = 0; i < aLines.size(); i++ )
    {
        PCB_SHAPE* s = aLines[i];

        if( s->GetShape() != SHAPE_T::SEGMENT )
            continue;

        double sx0 = mm( s->GetStart().x ), sy0 = mm( s->GetStart().y );
        double sx1 = mm( s->GetEnd().x ), sy1 = mm( s->GetEnd().y );

        if( aVertical ? ( std::abs( sx0 - c ) > EPS || std::abs( sx1 - c ) > EPS )
                      : ( std::abs( sy0 - c ) > EPS || std::abs( sy1 - c ) > EPS ) )
            continue;

        double a = aVertical ? sy0 : sx0, b = aVertical ? sy1 : sx1;
        double lo = std::min( a, b ), hi = std::max( a, b );

        if( lo > t0 + EPS || hi < t1 - EPS )
            continue;

        double width = mm( s->GetWidth() );
        std::vector<PCB_SHAPE*> parts;

        auto piece = [&]( double p, double q )
        {
            if( q - p > EPS )
                parts.push_back( aVertical ? edgeLine( aPanel, c, p, c, q, width ) : edgeLine( aPanel, p, c, q, c, width ) );
        };

        piece( lo, t0 );
        piece( t1, hi );
        delete s;
        aLines.erase( aLines.begin() + i );
        aLines.insert( aLines.begin() + i, parts.begin(), parts.end() );
        return true;
    }

    return false;
}


std::vector<double> tabStarts( double lo, double hi, int n, double w )
{
    std::vector<double> out;
    double              L = hi - lo;

    if( L < w + 0.5 )
        return out;

    for( int k = 0; k < n; k++ )
        out.push_back( lo + ( L * ( k + 0.5 ) ) / n - w / 2 );

    return out;
}


FOOTPRINT* panelFootprint( BOARD* aPanel, double x, double y, const wxString& aName, const wxString& aRef,
                           bool aSmd )
{
    FOOTPRINT* fp = new FOOTPRINT( aPanel );
    fp->SetFPIDAsString( wxS( "Panel:" ) + aName );
    fp->SetPosition( VECTOR2I( iu( x ), iu( y ) ) );
    fp->SetReference( aRef );
    fp->SetValue( aName );
    fp->Reference().SetVisible( false );
    fp->Value().SetVisible( false );
    fp->Reference().SetLayer( F_Fab );
    fp->Value().SetLayer( F_Fab );
    fp->SetAttributes( ( aSmd ? FP_SMD : 0 ) | FP_EXCLUDE_FROM_BOM | ( aSmd ? 0 : FP_EXCLUDE_FROM_POS_FILES ) );
    fp->SetAllowMissingCourtyard( true );
    return fp;
}


FOOTPRINT* holesFootprint( BOARD* aPanel, double x, double y, const std::vector<std::array<double, 2>>& aPads,
                           double aDrill, const wxString& aName, const wxString& aRef )
{
    FOOTPRINT* fp = panelFootprint( aPanel, x, y, aName, aRef, false );

    for( const std::array<double, 2>& p : aPads )
    {
        PAD* pad = new PAD( fp );
        pad->SetAttribute( PAD_ATTRIB::NPTH );
        pad->SetShape( PADSTACK::ALL_LAYERS, PAD_SHAPE::CIRCLE );
        pad->SetSize( PADSTACK::ALL_LAYERS, VECTOR2I( iu( aDrill ), iu( aDrill ) ) );
        pad->SetDrillSize( VECTOR2I( iu( aDrill ), iu( aDrill ) ) );
        pad->SetLayerSet( PAD::UnplatedHoleMask() );
        pad->SetPosition( VECTOR2I( iu( p[0] ), iu( p[1] ) ) );
        fp->Add( pad );
    }

    return fp;
}


FOOTPRINT* fiducialFootprint( BOARD* aPanel, double x, double y, bool aBack, int aIndex )
{
    FOOTPRINT* fp = panelFootprint( aPanel, x, y, wxS( "Fiducial_1mm_Mask2mm" ),
                                    wxString::Format( wxS( "FID%d" ), aIndex ), true );
    fp->SetAttributes( FP_SMD | FP_EXCLUDE_FROM_BOM );

    PAD* pad = new PAD( fp );
    pad->SetAttribute( PAD_ATTRIB::SMD );
    pad->SetShape( PADSTACK::ALL_LAYERS, PAD_SHAPE::CIRCLE );
    pad->SetSize( PADSTACK::ALL_LAYERS, VECTOR2I( iu( 1 ), iu( 1 ) ) );
    pad->SetLayerSet( LSET( { F_Cu, F_Mask } ) );
    pad->SetLocalSolderMaskMargin( iu( 0.5 ) );
    pad->SetProperty( PAD_PROP::FIDUCIAL_GLBL );
    pad->SetPosition( fp->GetPosition() );
    fp->Add( pad );

    if( aBack )
        fp->Flip( fp->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );

    return fp;
}


BOARD* parseBoardText( const std::string& aText )
{
    struct UNCAPPED_READER : public STRING_LINE_READER
    {
        UNCAPPED_READER( const std::string& aT ) : STRING_LINE_READER( aT, wxS( "panel source" ) )
        {
            m_maxLineLength = std::numeric_limits<unsigned>::max() / 2;
        }
    };

    BOARD_ITEM* parsed = nullptr;

    try
    {
        UNCAPPED_READER           reader( aText );
        PCB_IO_KICAD_SEXPR_PARSER parser( &reader, nullptr, nullptr );
        parsed = parser.Parse();
    }
    catch( const IO_ERROR& e )
    {
        throw ANALYSIS_ERROR( "A board could not be read: " + std::string( e.What().ToUTF8() ) );
    }

    if( !parsed || parsed->Type() != PCB_T )
    {
        delete parsed;
        throw ANALYSIS_ERROR( "A board's text is not a board." );
    }

    BOARD* b = static_cast<BOARD*>( parsed );
    b->BuildConnectivity();
    return b;
}


/// The copper of one item that a cut might reach: tracks, vias, pads, filled zones.
bool copperNear( const BOARD* aPanel, const SHAPE_SEGMENT& aCut, double aClearance, const BOX& aCopy,
                 std::string& aWhat )
{
    int  clear = iu( aClearance );
    BOX2I area( VECTOR2I( iu( aCopy.x0 ), iu( aCopy.y0 ) ),
                VECTOR2I( iu( aCopy.w() ), iu( aCopy.h() ) ) );
    BOX2I cutBox = aCut.BBox( clear );

    for( PCB_TRACK* t : aPanel->Tracks() )
    {
        if( !area.Contains( t->GetPosition() ) || !t->GetBoundingBox().Intersects( cutBox ) )
            continue;

        if( t->GetEffectiveShape( t->GetLayer() )->Collide( &aCut, clear ) )
        {
            aWhat = t->Type() == PCB_VIA_T ? "a via" : "a track";
            return true;
        }
    }

    for( FOOTPRINT* fp : aPanel->Footprints() )
    {
        if( !area.Contains( fp->GetPosition() ) || !fp->GetBoundingBox().Intersects( cutBox ) )
            continue;

        for( PAD* pad : fp->Pads() )
        {
            if( !( pad->GetLayerSet() & LSET::AllCuMask() ).any() || pad->GetAttribute() == PAD_ATTRIB::NPTH )
                continue;

            if( pad->GetEffectiveShape( pad->GetPrincipalLayer() )->Collide( &aCut, clear ) )
            {
                aWhat = "pad " + std::string( fp->GetReference().ToUTF8() ) + "."
                        + std::string( pad->GetNumber().ToUTF8() );
                return true;
            }
        }
    }

    for( ZONE* z : aPanel->Zones() )
    {
        if( z->GetIsRuleArea() || !z->GetBoundingBox().Intersects( cutBox ) )
            continue;

        if( !area.Contains( z->GetBoundingBox().Centre() ) )
            continue;

        for( PCB_LAYER_ID layer : z->GetLayerSet().CuStack() )
        {
            std::shared_ptr<SHAPE_POLY_SET> fill = z->GetFilledPolysList( layer );

            if( fill && fill->OutlineCount() && fill->Collide( &aCut, clear ) )
            {
                aWhat = "the " + std::string( z->GetNetname().ToUTF8() ) + " pour";
                return true;
            }
        }
    }

    return false;
}


PCB_DIM_ALIGNED* dimension( BOARD* aPanel, double x0, double y0, double x1, double y1, double aHeight )
{
    PCB_DIM_ALIGNED* d = new PCB_DIM_ALIGNED( aPanel, PCB_DIM_ALIGNED_T );
    const BOARD_DESIGN_SETTINGS& bds = aPanel->GetDesignSettings();

    d->SetLayer( Dwgs_User );
    d->SetStart( VECTOR2I( iu( x0 ), iu( y0 ) ) );
    d->SetEnd( VECTOR2I( iu( x1 ), iu( y1 ) ) );
    d->SetHeight( iu( aHeight ) );
    d->SetUnitsMode( DIM_UNITS_MODE::MM );
    d->SetPrecision( DIM_PRECISION::X_XX );
    d->SetTextSize( bds.GetTextSize( Dwgs_User ) );
    d->SetTextThickness( bds.GetTextThickness( Dwgs_User ) );
    d->SetLineThickness( bds.GetLineThickness( Dwgs_User ) );
    d->Update();
    return d;
}

} // namespace


BOARD* ReadBoardText( const std::string& aText )
{
    return parseBoardText( aText );
}


std::string BoardText( const BOARD* aBoard )
{
    STRING_FORMATTER   formatter;
    PCB_IO_KICAD_SEXPR io;
    io.FormatBoardToFormatter( &formatter, const_cast<BOARD*>( aBoard ), nullptr );
    return formatter.GetString();
}


PANEL_OPTIONS PanelOptionsFromJson( const json& r )
{
    PANEL_OPTIONS o;
    auto num = [&]( const char* k, double& v ) { if( r.contains( k ) && r[k].is_number() ) v = r[k].get<double>(); };
    auto str = [&]( const char* k, std::string& v ) { if( r.contains( k ) && r[k].is_string() ) v = r[k].get<std::string>(); };
    auto flag = [&]( const char* k, bool& v ) { if( r.contains( k ) && r[k].is_boolean() ) v = r[k].get<bool>(); };

    str( "separation", o.separation );
    num( "spacing", o.spacing );
    str( "rails", o.rails );
    num( "rail_width", o.railWidth );
    str( "arrange", o.arrange );
    num( "tab_width", o.tabWidth );

    if( r.contains( "tabs_per_edge" ) && r["tabs_per_edge"].is_number() )
        o.tabsPerEdge = (int) std::lround( r["tabs_per_edge"].get<double>() );

    num( "mousebite_drill", o.mbDrill );
    num( "mousebite_pitch", o.mbPitch );
    num( "mousebite_offset", o.mbOffset );
    str( "fiducials", o.fiducials );
    flag( "tooling_holes", o.toolingHoles );
    num( "tooling_drill", o.toolingDrill );
    flag( "dimensions", o.dimensions );

    if( r.contains( "name" ) && r["name"].is_string() )
    {
        o.name = r["name"].get<std::string>();
        o.label = !o.name.empty();

        if( o.name.empty() )
            o.name = "Panel";
    }

    const json& c = r.contains( "checks" ) && r["checks"].is_object() ? r["checks"] : r;
    auto cnum = [&]( const char* k, double& v ) { if( c.contains( k ) && c[k].is_number() ) v = c[k].get<double>(); };
    cnum( "mill_diameter", o.millDiameter );
    cnum( "vscore_clearance", o.vscoreClearance );
    cnum( "cut_clearance", o.cutClearance );
    cnum( "min_width", o.minWidth );
    cnum( "min_height", o.minHeight );
    cnum( "max_width", o.maxWidth );
    cnum( "max_height", o.maxHeight );
    return o;
}


PANEL_RESULT Panelize( const std::vector<PANEL_SOURCE>& aSources, const PANEL_OPTIONS& o )
{
    PANEL_RESULT res;

    if( aSources.empty() )
        throw ANALYSIS_ERROR( "Give at least one board to panelize." );

    int total = 0;

    for( const PANEL_SOURCE& s : aSources )
    {
        if( !s.board )
            throw ANALYSIS_ERROR( "A board to panelize is missing." );

        if( s.nx < 1 || s.ny < 1 )
            throw ANALYSIS_ERROR( "Columns and rows are whole numbers from 1." );

        total += s.nx * s.ny;
    }

    if( total < 2 || total > 400 )
        throw ANALYSIS_ERROR( "A panel holds 2 to 400 boards in all." );

    const std::string sep = o.separation.empty() ? "tabs" : o.separation;

    if( sep != "tabs" && sep != "mousebites" && sep != "vscore" )
        throw ANALYSIS_ERROR( "separation is tabs, mousebites or vscore" );

    const std::string rails = o.rails.empty() ? "tb" : o.rails;

    if( rails != "tb" && rails != "lr" && rails != "all" && rails != "none" )
        throw ANALYSIS_ERROR( "rails is tb, lr, all or none" );

    const bool   vscore = sep == "vscore";
    const double g = vscore ? 0 : std::max( 0.5, o.spacing );
    const double rw = rails == "none" ? 0 : std::max( 2.0, o.railWidth );
    const bool   Rt = rails == "tb" || rails == "all", Rb = Rt;
    const bool   Rl = rails == "lr" || rails == "all", Rr = Rl;
    const double tabW = o.tabWidth >= 0 ? o.tabWidth : ( sep == "mousebites" ? 5 : 3 );

    auto check = [&]( const char* sev, const std::string& code, const std::string& text, double x = 0, double y = 0,
                      int board = 0 )
    {
        res.checks.push_back( { sev, code, text, x, y, board } );
    };

    // each source's outline
    std::vector<BOX>  boxes;
    std::vector<bool> rect;

    for( const PANEL_SOURCE& s : aSources )
    {
        BOX  b;
        bool rectangular = true;

        if( !outlineBox( s.board, b, rectangular ) )
            throw ANALYSIS_ERROR( "\"" + s.name + "\" has no outline on Edge.Cuts to repeat." );

        boxes.push_back( b );
        rect.push_back( rectangular );
        res.sizes.push_back( { r6( b.w() ), r6( b.h() ) } );

        if( vscore && !rectangular )
            res.warnings.push_back( "\"" + s.name + "\" has arcs or curves in its outline: a V-score cuts straight "
                                    "through, so each copy comes out as its outline's bounding rectangle." );
    }

    // boards of different stackups cannot share a panel
    const BOARD* first = aSources[0].board;

    for( size_t i = 1; i < aSources.size(); i++ )
    {
        const BOARD* b = aSources[i].board;

        if( b->GetCopperLayerCount() != first->GetCopperLayerCount() )
        {
            check( "error", "stackup_mismatch",
                   "\"" + aSources[i].name + "\" has " + std::to_string( b->GetCopperLayerCount() ) + " copper layers and \""
                           + aSources[0].name + "\" " + std::to_string( first->GetCopperLayerCount() )
                           + ": boards of different stackups cannot share a panel." );
        }
        else if( std::abs( b->GetDesignSettings().GetBoardThickness()
                           - first->GetDesignSettings().GetBoardThickness() ) > iu( 0.01 ) )
        {
            check( "error", "stackup_mismatch",
                   "\"" + aSources[i].name + "\" is " + fmt( mm( b->GetDesignSettings().GetBoardThickness() ) )
                           + " mm thick and \"" + aSources[0].name + "\" "
                           + fmt( mm( first->GetDesignSettings().GetBoardThickness() ) )
                           + " mm: boards of different thickness cannot share a panel." );
        }
    }

    // the blocks, side by side (row) or one under the other (column), and every copy's box
    const BOX& b0 = boxes[0];
    double     cursor = 0;
    bool       column = o.arrange == "column";

    for( size_t s = 0; s < aSources.size(); s++ )
    {
        const PANEL_SOURCE& src = aSources[s];
        const BOX&          b = boxes[s];
        double              bx = b0.x0 + ( column ? 0 : cursor ), by = b0.y0 + ( column ? cursor : 0 );

        for( int j = 0; j < src.ny; j++ )
        {
            for( int i = 0; i < src.nx; i++ )
            {
                PANEL_COPY c;
                c.n = (int) res.copies.size() + 1;
                c.source = (int) s;
                c.x0 = bx + i * ( b.w() + g );
                c.y0 = by + j * ( b.h() + g );
                c.x1 = c.x0 + b.w();
                c.y1 = c.y0 + b.h();
                c.rotated = src.yinyang && ( ( i + j ) % 2 == 1 );
                res.copies.push_back( c );
            }
        }

        double bw = src.nx * b.w() + ( src.nx - 1 ) * g, bh = src.ny * b.h() + ( src.ny - 1 ) * g;
        cursor += ( column ? bh : bw ) + g;
    }

    // the window the copies stand in, and the panel round it
    double cx0 = 1e18, cy0 = 1e18, cx1 = -1e18, cy1 = -1e18;

    for( const PANEL_COPY& c : res.copies )
    {
        cx0 = std::min( cx0, c.x0 );
        cy0 = std::min( cy0, c.y0 );
        cx1 = std::max( cx1, c.x1 );
        cy1 = std::max( cy1, c.y1 );
    }

    const double wx0 = cx0 - ( Rl ? g : 0 ), wy0 = cy0 - ( Rt ? g : 0 );
    const double wx1 = cx1 + ( Rr ? g : 0 ), wy1 = cy1 + ( Rb ? g : 0 );
    const double px0 = wx0 - ( Rl ? rw : 0 ), py0 = wy0 - ( Rt ? rw : 0 );
    const double px1 = wx1 + ( Rr ? rw : 0 ), py1 = wy1 + ( Rb ? rw : 0 );

    // the panel board: the first source's header (layers, setup, stackup, title block), nothing on it
    res.panel = CopyBoard( first );

    if( !res.panel )
        throw ANALYSIS_ERROR( "The board could not be copied." );

    BOARD* panel = res.panel.get();
    panel->RemoveAll();

    // RemoveAll() takes net 0 too; put it back so unplated holes and loose items can stand on it
    panel->Add( new NETINFO_ITEM( panel, wxEmptyString, NETINFO_LIST::UNCONNECTED ) );

    bool onBack = false;
    std::vector<std::vector<PCB_SHAPE*>> outlines( res.copies.size() );

    // the copies
    for( PANEL_COPY& c : res.copies )
    {
        const PANEL_SOURCE& src = aSources[c.source];
        const BOX&          b = boxes[c.source];
        const VECTOR2I      delta( iu( c.x0 - b.x0 ), iu( c.y0 - b.y0 ) );
        const VECTOR2I      centre( iu( ( c.x0 + c.x1 ) / 2 ), iu( ( c.y0 + c.y1 ) / 2 ) );
        const wxString      prefix = wxString::Format( wxS( "Board_%d-" ), c.n );

        std::map<int, NETINFO_ITEM*> nets;
        nets[0] = NETINFO_LIST::OrphanedItem();

        for( NETINFO_ITEM* net : src.board->GetNetInfo() )
        {
            if( net->GetNetCode() <= 0 )
                continue;

            NETINFO_ITEM* n = new NETINFO_ITEM( panel, prefix + net->GetNetname() );
            panel->Add( n );
            nets[net->GetNetCode()] = n;
        }

        auto netOf = [&]( int aCode ) -> NETINFO_ITEM*
        {
            auto it = nets.find( aCode );
            return it == nets.end() ? NETINFO_LIST::OrphanedItem() : it->second;
        };

        std::map<KIID, BOARD_ITEM*> made;

        auto place = [&]( BOARD_ITEM* aItem )
        {
            aItem->Move( delta );

            if( c.rotated )
                aItem->Rotate( centre, ANGLE_180 );
        };

        auto take = [&]( const BOARD_ITEM* aFrom ) -> BOARD_ITEM*
        {
            BOARD_ITEM* dupe = aFrom->Duplicate( false );
            dupe->SetParentGroup( nullptr );
            made[aFrom->m_Uuid] = dupe;

            if( dupe->IsConnected() )
                static_cast<BOARD_CONNECTED_ITEM*>( dupe )->SetNet(
                        netOf( static_cast<const BOARD_CONNECTED_ITEM*>( aFrom )->GetNetCode() ) );

            return dupe;
        };

        for( FOOTPRINT* fp : src.board->Footprints() )
        {
            FOOTPRINT* dupe = static_cast<FOOTPRINT*>( take( fp ) );

            for( size_t k = 0; k < dupe->Pads().size() && k < fp->Pads().size(); k++ )
                dupe->Pads()[k]->SetNet( netOf( fp->Pads()[k]->GetNetCode() ) );

            for( size_t k = 0; k < dupe->Zones().size() && k < fp->Zones().size(); k++ )
                dupe->Zones()[k]->SetNet( netOf( fp->Zones()[k]->GetNetCode() ) );

            if( fp->GetLayer() == B_Cu )
                onBack = true;

            place( dupe );
            panel->Add( dupe, ADD_MODE::APPEND, true );
        }

        for( PCB_TRACK* t : src.board->Tracks() )
        {
            BOARD_ITEM* dupe = take( t );
            place( dupe );
            panel->Add( dupe, ADD_MODE::APPEND, true );
        }

        for( ZONE* z : src.board->Zones() )
        {
            BOARD_ITEM* dupe = take( z );
            place( dupe );
            panel->Add( dupe, ADD_MODE::APPEND, true );
        }

        for( BOARD_ITEM* d : src.board->Drawings() )
        {
            if( d->Type() == PCB_SHAPE_T && d->GetLayer() == Edge_Cuts )
            {
                if( vscore )
                    continue;

                PCB_SHAPE* s = static_cast<PCB_SHAPE*>( d->Duplicate( false ) );
                s->SetParentGroup( nullptr );
                s->SetParent( panel );
                place( s );

                if( s->GetShape() == SHAPE_T::RECTANGLE && s->GetCornerRadius() == 0 )
                {
                    rectToLines( panel, s, outlines[c.n - 1] );
                    delete s;
                }
                else
                {
                    outlines[c.n - 1].push_back( s );
                }

                continue;
            }

            BOARD_ITEM* dupe = take( d );
            place( dupe );
            panel->Add( dupe, ADD_MODE::APPEND, true );
        }

        // groups again, of the copies' items (tuning patterns and other generators are left out; their tracks stay)
        for( PCB_GROUP* grp : src.board->Groups() )
        {
            PCB_GROUP* ng = new PCB_GROUP( panel );
            ng->SetName( grp->GetName() );

            for( EDA_ITEM* m : grp->GetItems() )
            {
                auto it = made.find( m->m_Uuid );

                if( it != made.end() )
                    ng->AddItem( it->second );
            }

            if( ng->GetItems().empty() )
                delete ng;
            else
                panel->Add( ng, ADD_MODE::APPEND, true );
        }
    }

    // separation
    std::vector<PCB_SHAPE*> frame;
    std::vector<int>        sidesHeld( res.copies.size(), 0 );

    if( vscore )
    {
        PCB_SHAPE outer( panel, SHAPE_T::RECTANGLE );
        outer.SetStart( VECTOR2I( iu( px0 ), iu( py0 ) ) );
        outer.SetEnd( VECTOR2I( iu( px1 ), iu( py1 ) ) );
        outer.SetStroke( STROKE_PARAMS( iu( 0.05 ), LINE_STYLE::SOLID ) );
        rectToLines( panel, &outer, frame );

        std::set<double> vx, hy;

        for( const PANEL_COPY& c : res.copies )
        {
            for( double x : { c.x0, c.x1 } )
            {
                if( ( x > cx0 + EPS || Rl ) && ( x < cx1 - EPS || Rr ) )
                    vx.insert( r6( x ) );
            }

            for( double y : { c.y0, c.y1 } )
            {
                if( ( y > cy0 + EPS || Rt ) && ( y < cy1 - EPS || Rb ) )
                    hy.insert( r6( y ) );
            }
        }

        // close values are one line (copies butted together)
        auto merge = []( std::set<double>& s )
        {
            std::set<double> out;
            double           last = -1e18;

            for( double v : s )
            {
                if( v - last > EPS )
                    out.insert( v );

                last = v;
            }

            s = out;
        };

        merge( vx );
        merge( hy );

        auto addText = [&]( double x, double y, double deg, bool right )
        {
            PCB_TEXT* t = new PCB_TEXT( panel );
            t->SetText( wxS( "V-SCORE" ) );
            t->SetLayer( Cmts_User );
            t->SetTextSize( VECTOR2I( iu( 1 ), iu( 1 ) ) );
            t->SetTextThickness( iu( 0.15 ) );
            t->SetTextAngle( EDA_ANGLE( deg, DEGREES_T ) );
            t->SetPosition( VECTOR2I( iu( x ), iu( y ) ) );

            if( right )
                t->SetHorizJustify( GR_TEXT_H_ALIGN_RIGHT );

            panel->Add( t, ADD_MODE::APPEND, true );
        };

        for( double x : vx )
        {
            panel->Add( edgeLine( panel, x, py0 - 2, x, py1 + 2, 0.1, Cmts_User ), ADD_MODE::APPEND, true );
            addText( x, py0 - 3, 90, false );
            res.vscores++;

            for( const PANEL_COPY& c : res.copies )
            {
                if( x > c.x0 + EPS && x < c.x1 - EPS )
                {
                    check( "error", "vscore_cuts_board",
                           "The V-score at x " + fmt( x ) + " mm runs through board " + std::to_string( c.n ) + " (\""
                                   + aSources[c.source].name + "\"): line the boards up, or separate them with tabs.",
                           x, ( c.y0 + c.y1 ) / 2, c.n );
                }
            }
        }

        for( double y : hy )
        {
            panel->Add( edgeLine( panel, px0 - 2, y, px1 + 2, y, 0.1, Cmts_User ), ADD_MODE::APPEND, true );
            addText( px0 - 3, y, 0, true );
            res.vscores++;

            for( const PANEL_COPY& c : res.copies )
            {
                if( y > c.y0 + EPS && y < c.y1 - EPS )
                {
                    check( "error", "vscore_cuts_board",
                           "The V-score at y " + fmt( y ) + " mm runs through board " + std::to_string( c.n ) + " (\""
                                   + aSources[c.source].name + "\"): line the boards up, or separate them with tabs.",
                           ( c.x0 + c.x1 ) / 2, y, c.n );
                }
            }
        }

        // copper too close to a V-score line
        for( const PANEL_COPY& c : res.copies )
        {
            sidesHeld[c.n - 1] = 4;
            BOX box{ c.x0, c.y0, c.x1, c.y1 };

            auto test = [&]( double ax, double ay, double bx, double by )
            {
                SHAPE_SEGMENT cut( VECTOR2I( iu( ax ), iu( ay ) ), VECTOR2I( iu( bx ), iu( by ) ), 0 );
                std::string   what;

                if( copperNear( panel, cut, o.vscoreClearance, box, what ) )
                {
                    check( "warning", "copper_near_vscore",
                           "On board " + std::to_string( c.n ) + ", " + what + " is closer than "
                                   + fmt( o.vscoreClearance ) + " mm to a V-score line: the score may cut or crack it.",
                           ( ax + bx ) / 2, ( ay + by ) / 2, c.n );
                }
            };

            if( vx.count( r6( c.x0 ) ) ) test( c.x0, c.y0, c.x0, c.y1 );
            if( vx.count( r6( c.x1 ) ) ) test( c.x1, c.y0, c.x1, c.y1 );
            if( hy.count( r6( c.y0 ) ) ) test( c.x0, c.y0, c.x1, c.y0 );
            if( hy.count( r6( c.y1 ) ) ) test( c.x0, c.y1, c.x1, c.y1 );
        }
    }
    else
    {
        // the rails: outer edges, inner (window) edges, and the caps where a rail ends at an open side
        std::vector<PCB_SHAPE*> winT, winB, winL, winR;

        if( Rt )
        {
            frame.push_back( edgeLine( panel, px0, py0, px1, py0 ) );
            winT.push_back( edgeLine( panel, wx0, wy0, wx1, wy0 ) );
            if( !Rl ) frame.push_back( edgeLine( panel, px0, py0, px0, wy0 ) );
            if( !Rr ) frame.push_back( edgeLine( panel, px1, py0, px1, wy0 ) );
        }

        if( Rb )
        {
            frame.push_back( edgeLine( panel, px0, py1, px1, py1 ) );
            winB.push_back( edgeLine( panel, wx0, wy1, wx1, wy1 ) );
            if( !Rl ) frame.push_back( edgeLine( panel, px0, wy1, px0, py1 ) );
            if( !Rr ) frame.push_back( edgeLine( panel, px1, wy1, px1, py1 ) );
        }

        if( Rl )
        {
            frame.push_back( edgeLine( panel, px0, py0, px0, py1 ) );
            winL.push_back( edgeLine( panel, wx0, wy0, wx0, wy1 ) );
            if( !Rt ) frame.push_back( edgeLine( panel, px0, py0, wx0, py0 ) );
            if( !Rb ) frame.push_back( edgeLine( panel, px0, py1, wx0, py1 ) );
        }

        if( Rr )
        {
            frame.push_back( edgeLine( panel, px1, py0, px1, py1 ) );
            winR.push_back( edgeLine( panel, wx1, wy0, wx1, wy1 ) );
            if( !Rt ) frame.push_back( edgeLine( panel, wx1, py0, px1, py0 ) );
            if( !Rb ) frame.push_back( edgeLine( panel, wx1, py1, px1, py1 ) );
        }

        const double drill = o.mbDrill, pitch = std::max( drill + 0.1, o.mbPitch ), off = o.mbOffset;
        int          skipped = 0, biteRows = 0;
        std::vector<std::array<bool, 4>> held( res.copies.size(), { false, false, false, false } );

        // one row of mouse bites along a tab's edge on a copy, and the copper check beside it
        auto biteRow = [&]( int aCopy, bool aVertical, double c, double inward, double t0 )
        {
            int    count = std::max( 2, (int) std::floor( ( tabW - drill ) / pitch ) + 1 );
            double span = ( count - 1 ) * pitch, s0 = t0 + ( tabW - span ) / 2, cc = c + inward * off;
            std::vector<std::array<double, 2>> pads;

            for( int k = 0; k < count; k++ )
            {
                double t = s0 + k * pitch;
                pads.push_back( aVertical ? std::array<double, 2>{ cc, t } : std::array<double, 2>{ t, cc } );
            }

            const std::array<double, 2>& mid = pads[pads.size() / 2];
            panel->Add( holesFootprint( panel, mid[0], mid[1], pads, drill, wxS( "MouseBites" ),
                                        wxString::Format( wxS( "KIMB%d" ), ++biteRows ) ),
                        ADD_MODE::APPEND, true );
            res.holes += (int) pads.size();

            const PANEL_COPY& cp = res.copies[aCopy];
            BOX               box{ cp.x0, cp.y0, cp.x1, cp.y1 };
            double            reach = drill / 2;
            SHAPE_SEGMENT     cut( aVertical ? VECTOR2I( iu( cc ), iu( s0 ) ) : VECTOR2I( iu( s0 ), iu( cc ) ),
                                   aVertical ? VECTOR2I( iu( cc ), iu( s0 + span ) ) : VECTOR2I( iu( s0 + span ), iu( cc ) ),
                                   iu( 2 * reach ) );
            std::string what;

            if( copperNear( panel, cut, o.cutClearance, box, what ) )
            {
                check( "warning", "copper_near_bites",
                       "On board " + std::to_string( cp.n ) + ", " + what + " is closer than " + fmt( o.cutClearance )
                               + " mm to a row of mouse bites: breaking the tab can tear it.",
                       mid[0], mid[1], cp.n );
            }
        };

        // a tab across the channel between c0 (this copy's edge) and c1 (the far side) along [t0, t0 + tabW]; where
        // either edge is not straight there (a notch, a rounded corner, a connector's cut-out) the tab slides along the
        // shared stretch [aLo, aHi] to the nearest place both edges are straight
        auto tab = [&]( int aCopy, int aSide, bool aVertical, double c0, double c1, double t0,
                        std::vector<PCB_SHAPE*>& aNear, std::vector<PCB_SHAPE*>& aFar, int aFarCopy, int aFarSide,
                        double inward0, double inward1, double aLo, double aHi )
        {
            if( !canCut( aNear, aVertical, c0, t0, t0 + tabW ) || !canCut( aFar, aVertical, c1, t0, t0 + tabW ) )
            {
                const double step = 0.25;
                bool         found = false;

                for( double d = step; !found && ( t0 - d >= aLo - EPS || t0 + d + tabW <= aHi + EPS ); d += step )
                {
                    for( double t : { t0 - d, t0 + d } )
                    {
                        if( t < aLo - EPS || t + tabW > aHi + EPS )
                            continue;

                        if( canCut( aNear, aVertical, c0, t, t + tabW ) && canCut( aFar, aVertical, c1, t, t + tabW ) )
                        {
                            t0 = t;
                            found = true;
                            break;
                        }
                    }
                }
            }

            double t1 = t0 + tabW;

            if( !cutGap( panel, aNear, aVertical, c0, t0, t1 ) )
            {
                skipped++;
                return;
            }

            if( !cutGap( panel, aFar, aVertical, c1, t0, t1 ) )
            {
                skipped++;   // put the near side back: a tab that only reaches one side would leave a loose slot
                aNear.push_back( aVertical ? edgeLine( panel, c0, t0, c0, t1 ) : edgeLine( panel, t0, c0, t1, c0 ) );
                return;
            }

            frame.push_back( aVertical ? edgeLine( panel, c0, t0, c1, t0 ) : edgeLine( panel, t0, c0, t0, c1 ) );
            frame.push_back( aVertical ? edgeLine( panel, c0, t1, c1, t1 ) : edgeLine( panel, t1, c0, t1, c1 ) );
            res.tabs++;
            res.copies[aCopy].tabs++;
            held[aCopy][aSide] = true;

            if( aFarCopy >= 0 )
            {
                res.copies[aFarCopy].tabs++;
                held[aFarCopy][aFarSide] = true;
            }

            if( sep == "mousebites" )
            {
                biteRow( aCopy, aVertical, c0, inward0, t0 );

                if( aFarCopy >= 0 )
                    biteRow( aFarCopy, aVertical, c1, inward1, t0 );
            }
        };

        auto perEdge = [&]( double L )
        {
            return o.tabsPerEdge > 0 ? std::min( 8, o.tabsPerEdge )
                                     : std::max( 1, std::min( 4, (int) std::lround( L / 35 ) ) );
        };

        // sides: 0 right, 1 bottom, 2 left, 3 top
        for( size_t k = 0; k < res.copies.size(); k++ )
        {
            const PANEL_COPY a = res.copies[k];

            // right: every copy across the channel, else the right rail
            bool any = false;

            for( size_t m = 0; m < res.copies.size(); m++ )
            {
                const PANEL_COPY& b = res.copies[m];

                if( m == k || std::abs( b.x0 - ( a.x1 + g ) ) > EPS )
                    continue;

                double lo = std::max( a.y0, b.y0 ), hi = std::min( a.y1, b.y1 );

                if( hi - lo < tabW + 0.5 )
                    continue;

                any = true;

                for( double t : tabStarts( lo, hi, perEdge( hi - lo ), tabW ) )
                    tab( (int) k, 0, true, a.x1, b.x0, t, outlines[k], outlines[m], (int) m, 2, -1, 1, lo, hi );
            }

            if( !any && Rr && std::abs( a.x1 + g - wx1 ) < EPS )
            {
                for( double t : tabStarts( a.y0, a.y1, perEdge( a.h() ), tabW ) )
                    tab( (int) k, 0, true, a.x1, wx1, t, outlines[k], winR, -1, 0, -1, 0, a.y0, a.y1 );
            }

            if( Rl && std::abs( a.x0 - g - wx0 ) < EPS )
            {
                for( double t : tabStarts( a.y0, a.y1, perEdge( a.h() ), tabW ) )
                    tab( (int) k, 2, true, a.x0, wx0, t, outlines[k], winL, -1, 0, 1, 0, a.y0, a.y1 );
            }

            // down: every copy below the channel, else the bottom rail
            any = false;

            for( size_t m = 0; m < res.copies.size(); m++ )
            {
                const PANEL_COPY& b = res.copies[m];

                if( m == k || std::abs( b.y0 - ( a.y1 + g ) ) > EPS )
                    continue;

                double lo = std::max( a.x0, b.x0 ), hi = std::min( a.x1, b.x1 );

                if( hi - lo < tabW + 0.5 )
                    continue;

                any = true;

                for( double t : tabStarts( lo, hi, perEdge( hi - lo ), tabW ) )
                    tab( (int) k, 1, false, a.y1, b.y0, t, outlines[k], outlines[m], (int) m, 3, -1, 1, lo, hi );
            }

            if( !any && Rb && std::abs( a.y1 + g - wy1 ) < EPS )
            {
                for( double t : tabStarts( a.x0, a.x1, perEdge( a.w() ), tabW ) )
                    tab( (int) k, 1, false, a.y1, wy1, t, outlines[k], winB, -1, 0, -1, 0, a.x0, a.x1 );
            }

            if( Rt && std::abs( a.y0 - g - wy0 ) < EPS )
            {
                for( double t : tabStarts( a.x0, a.x1, perEdge( a.w() ), tabW ) )
                    tab( (int) k, 3, false, a.y0, wy0, t, outlines[k], winT, -1, 0, 1, 0, a.x0, a.x1 );
            }
        }

        if( skipped )
        {
            res.warnings.push_back( std::to_string( skipped ) + " tab" + ( skipped == 1 ? "" : "s" )
                                    + " left out: the outline is not straight there (a tab needs a straight edge "
                                    + fmt( tabW ) + " mm long on both sides of the channel)." );
        }

        for( size_t k = 0; k < res.copies.size(); k++ )
        {
            const PANEL_COPY& c = res.copies[k];
            int sides = (int) std::count( held[k].begin(), held[k].end(), true );
            sidesHeld[k] = sides;

            if( sides == 0 )
            {
                check( "error", "copy_not_held",
                       "Board " + std::to_string( c.n ) + " (\"" + aSources[c.source].name
                               + "\") has no tab: it falls out of the panel. Give it a rail or a neighbour with a straight "
                                 "edge.",
                       ( c.x0 + c.x1 ) / 2, ( c.y0 + c.y1 ) / 2, c.n );
            }
            else if( sides == 1 )
            {
                check( "warning", "copy_held_one_side",
                       "Board " + std::to_string( c.n ) + " (\"" + aSources[c.source].name
                               + "\") is held on one side only: it can flex or snap off during assembly.",
                       ( c.x0 + c.x1 ) / 2, ( c.y0 + c.y1 ) / 2, c.n );
            }
        }

        if( !res.tabs )
            res.warnings.push_back( "No tab holds the copies: give rails, or an outline with straight edges." );

        // the router bit must fit the channel
        if( g + EPS < o.millDiameter )
        {
            check( "error", "channel_too_narrow",
                   "The channel between boards is " + fmt( g ) + " mm and the router bit " + fmt( o.millDiameter )
                           + " mm: widen the spacing to at least the bit." );
        }

        for( auto* v : { &winT, &winB, &winL, &winR } )
            frame.insert( frame.end(), v->begin(), v->end() );
    }

    for( std::vector<PCB_SHAPE*>& l : outlines )
        frame.insert( frame.end(), l.begin(), l.end() );

    for( PCB_SHAPE* s : frame )
    {
        s->SetParent( panel );
        panel->Add( s, ADD_MODE::APPEND, true );
    }

    // parts that overhang their board's edge into the channel or a neighbour
    for( FOOTPRINT* fp : panel->Footprints() )
    {
        if( fp->GetFPID().GetLibNickname() == "Panel" )
            continue;

        BOX2I    bb = fp->GetBoundingBox( false );
        VECTOR2I p = fp->GetPosition();

        // the copy a part belongs to: its pads' net prefix (Board_<n>-), else the copy it sits on
        int own = 0;

        for( PAD* pad : fp->Pads() )
        {
            const std::string net = pad->GetNetname().ToStdString();

            if( net.rfind( "Board_", 0 ) == 0 )
            {
                own = std::atoi( net.c_str() + 6 );
                break;
            }
        }

        if( own > 0 )
        {
            const auto it = std::find_if( res.copies.begin(), res.copies.end(),
                                          [&]( const PANEL_COPY& c ) { return c.n == own; } );

            if( it != res.copies.end()
                && ( mm( p.x ) < it->x0 || mm( p.x ) > it->x1 || mm( p.y ) < it->y0 || mm( p.y ) > it->y1 ) )
            {
                // a part placed off its board (an unplaced part parked beside it) lands on the next board or rail
                check( "error", "part_off_board",
                       std::string( fp->GetReference().ToUTF8() ) + " on board " + std::to_string( own )
                               + " is outside that board's outline, so it lands on the panel's next board or rail:"
                               + " place it on the board first.",
                       mm( p.x ), mm( p.y ), own );
                continue;
            }
        }

        for( const PANEL_COPY& c : res.copies )
        {
            if( mm( p.x ) < c.x0 || mm( p.x ) > c.x1 || mm( p.y ) < c.y0 || mm( p.y ) > c.y1 )
                continue;

            double over = std::max( { c.x0 - mm( bb.GetLeft() ), mm( bb.GetRight() ) - c.x1,
                                      c.y0 - mm( bb.GetTop() ), mm( bb.GetBottom() ) - c.y1 } );

            if( over > g + EPS || ( vscore && over > EPS ) )
            {
                check( vscore ? "error" : "warning", "part_overhang",
                       std::string( fp->GetReference().ToUTF8() ) + " on board " + std::to_string( c.n ) + " reaches "
                               + fmt( over ) + " mm past the board's edge, into "
                               + ( vscore ? "the next board" : "the next board or rail" )
                               + ": widen the spacing or place the boards so the overhangs face out.",
                       mm( p.x ), mm( p.y ), c.n );
            }

            break;
        }
    }

    // fiducials and tooling holes on the rails
    std::string fidMode = o.fiducials.empty() ? ( onBack ? "both" : "top" ) : o.fiducials;

    auto railY = [&]( bool top ) { return top ? py0 + rw / 2 : py1 - rw / 2; };
    auto railX = [&]( bool left ) { return left ? px0 + rw / 2 : px1 - rw / 2; };

    if( rw > 0 )
    {
        std::vector<std::array<double, 2>> spots;   // three corners: the missing fourth gives the panel's orientation

        if( Rt || Rb )
        {
            double tY = Rt ? railY( true ) : railY( false ), bY = Rb ? railY( false ) : railY( true );
            spots = { { px0 + 10, tY }, { px1 - 10, tY }, { px0 + 10, bY } };
        }
        else
        {
            double lX = railX( true ), rX = Rr ? railX( false ) : railX( true );
            spots = { { lX, py0 + 10 }, { lX, py1 - 10 }, { rX, py0 + 10 } };
        }

        if( fidMode != "none" )
        {
            int i = 1;

            for( const std::array<double, 2>& s : spots )
            {
                panel->Add( fiducialFootprint( panel, s[0], s[1], false, i++ ), ADD_MODE::APPEND, true );

                if( fidMode == "both" )
                    panel->Add( fiducialFootprint( panel, s[0], s[1], true, i++ ), ADD_MODE::APPEND, true );
            }

            if( rw < 5 - EPS )
            {
                check( "warning", "rail_too_narrow",
                       "The rails are " + fmt( rw ) + " mm wide: fiducials and tooling holes want 5 mm or more." );
            }
        }

        if( o.toolingHoles )
        {
            double d = o.toolingDrill;
            int    n = 1;
            std::vector<std::array<double, 2>> pts;

            if( Rt || Rb )
            {
                for( bool top : { true, false } )
                {
                    if( top ? Rt : Rb )
                    {
                        pts.push_back( { px0 + 4, railY( top ) } );
                        pts.push_back( { px1 - 4, railY( top ) } );
                    }
                }
            }
            else
            {
                for( bool left : { true, false } )
                {
                    if( left ? Rl : Rr )
                    {
                        pts.push_back( { railX( left ), py0 + 4 } );
                        pts.push_back( { railX( left ), py1 - 4 } );
                    }
                }
            }

            for( const std::array<double, 2>& p : pts )
            {
                panel->Add( holesFootprint( panel, p[0], p[1], { p }, d, wxS( "ToolingHole" ),
                                            wxString::Format( wxS( "KITH%d" ), n++ ) ),
                            ADD_MODE::APPEND, true );
            }
        }

        if( o.label )
        {
            std::string label = o.name.empty() ? "Panel" : o.name;
            int         boards = (int) res.copies.size();

            if( aSources.size() == 1 )
                label += " " + std::to_string( aSources[0].nx ) + " x " + std::to_string( aSources[0].ny );
            else
                label += " " + std::to_string( boards ) + " boards";

            double tx, ty, rot;

            if( Rt )      { tx = ( px0 + px1 ) / 2; ty = railY( true ); rot = 0; }
            else if( Rb ) { tx = ( px0 + px1 ) / 2; ty = railY( false ); rot = 0; }
            else          { tx = railX( true ); ty = ( py0 + py1 ) / 2; rot = 90; }

            PCB_TEXT* t = new PCB_TEXT( panel );
            t->SetText( wxString::FromUTF8( label ) );
            t->SetLayer( F_SilkS );
            t->SetTextSize( VECTOR2I( iu( 1.2 ), iu( 1.2 ) ) );
            t->SetTextThickness( iu( 0.18 ) );
            t->SetTextAngle( EDA_ANGLE( rot, DEGREES_T ) );
            t->SetPosition( VECTOR2I( iu( tx ), iu( ty ) ) );
            panel->Add( t, ADD_MODE::APPEND, true );
        }
    }
    else if( fidMode != "none" )
    {
        res.warnings.push_back( "No rails: no fiducials or tooling holes were added (the copies' own fiducials "
                                "remain)." );
    }

    // a panel for assembly wants fiducials somewhere
    bool fiducials = false;

    for( FOOTPRINT* fp : panel->Footprints() )
    {
        for( PAD* pad : fp->Pads() )
        {
            if( pad->GetProperty() == PAD_PROP::FIDUCIAL_GLBL || pad->GetProperty() == PAD_PROP::FIDUCIAL_LOCAL )
                fiducials = true;
        }
    }

    bool parts = false;

    for( FOOTPRINT* fp : panel->Footprints() )
    {
        if( fp->GetFPID().GetLibNickname() != "Panel" && !fp->IsExcludedFromPosFiles() )
            parts = true;
    }

    if( parts && !fiducials )
        check( "warning", "no_fiducials", "The panel has no fiducials: the assembly machine has nothing to align to." );

    // the panel's size
    res.width = r6( px1 - px0 );
    res.height = r6( py1 - py0 );

    if( res.width > o.maxWidth + EPS || res.height > o.maxHeight + EPS )
    {
        check( "error", "panel_too_large",
               "The panel is " + fmt( res.width ) + " x " + fmt( res.height ) + " mm, larger than "
                       + fmt( o.maxWidth ) + " x " + fmt( o.maxHeight ) + " mm: use fewer boards." );
    }

    if( res.width < o.minWidth - EPS || res.height < o.minHeight - EPS )
    {
        check( "warning", "panel_too_small",
               "The panel is " + fmt( res.width ) + " x " + fmt( res.height ) + " mm, smaller than "
                       + fmt( o.minWidth ) + " x " + fmt( o.minHeight )
                       + " mm that assembly lines usually take: add boards or wider rails." );
    }

    // dimensions: the panel, and the first copy and its pitch
    if( o.dimensions )
    {
        panel->Add( dimension( panel, px0, py0, px1, py0, -4 ), ADD_MODE::APPEND, true );
        panel->Add( dimension( panel, px0, py1, px0, py0, -4 ), ADD_MODE::APPEND, true );

        const PANEL_COPY& c = res.copies[0];
        panel->Add( dimension( panel, c.x0, c.y1, c.x1, c.y1, 0 - ( g > 0 ? g / 2 : 1.5 ) - 0.0 ), ADD_MODE::APPEND,
                    true );

        if( res.copies.size() > 1 && res.copies[1].source == c.source && std::abs( res.copies[1].y0 - c.y0 ) < EPS )
        {
            const PANEL_COPY& d = res.copies[1];
            panel->Add( dimension( panel, c.x0, c.y0, d.x0, d.y0, 3 ), ADD_MODE::APPEND, true );
        }
    }

    // the copies' nets in order, so the file's net table is stable
    panel->BuildListOfNets();
    return res;
}


json PanelReportJson( const PANEL_RESULT& r, const std::vector<PANEL_SOURCE>& aSources )
{
    json copies = json::array();

    for( const PANEL_COPY& c : r.copies )
    {
        copies.push_back( { { "n", c.n }, { "board", c.source }, { "name", aSources[c.source].name },
                            { "box", { r6( c.x0 ), r6( c.y0 ), r6( c.x1 ), r6( c.y1 ) } },
                            { "rotated", c.rotated }, { "tabs", c.tabs } } );
    }

    json checks = json::array();
    int  errors = 0, warnings = 0;

    for( const PANEL_CHECK& c : r.checks )
    {
        ( c.severity == "error" ? errors : warnings )++;
        checks.push_back( { { "severity", c.severity }, { "code", c.code }, { "text", c.text },
                            { "x", r6( c.x ) }, { "y", r6( c.y ) }, { "board", c.board } } );
    }

    json sizes = json::array();

    for( const std::array<double, 2>& s : r.sizes )
        sizes.push_back( { s[0], s[1] } );

    return { { "width", r.width },
             { "height", r.height },
             { "boards", (int) r.copies.size() },
             { "tabs", r.tabs },
             { "holes", r.holes },
             { "vscores", r.vscores },
             { "board_size", sizes.empty() ? json::array() : sizes[0] },
             { "board_sizes", sizes },
             { "copies", copies },
             { "checks", checks },
             { "errors", errors },
             { "check_warnings", warnings },
             { "warnings", r.warnings } };
}


json PanelPreviewJson( const BOARD* aPanel )
{
    json   lines = json::array(), holes = json::array();
    double x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;

    for( BOARD_ITEM* item : aPanel->Drawings() )
    {
        if( item->Type() != PCB_SHAPE_T )
            continue;

        PCB_SHAPE* s = static_cast<PCB_SHAPE*>( item );
        std::string layer = item->GetLayer() == Edge_Cuts ? "Edge.Cuts" : item->GetLayer() == Cmts_User ? "Cmts.User" : "";

        if( layer.empty() )
            continue;

        std::vector<VECTOR2I> pts;

        switch( s->GetShape() )
        {
        case SHAPE_T::SEGMENT:
            pts = { s->GetStart(), s->GetEnd() };
            break;

        case SHAPE_T::ARC:
        {
            SHAPE_ARC        arc( s->GetStart(), s->GetArcMid(), s->GetEnd(), 0 );
            SHAPE_LINE_CHAIN chain = arc.ConvertToPolyline( pcbIUScale.mmToIU( 0.05 ) );

            for( const VECTOR2I& p : chain.CPoints() )
                pts.push_back( p );

            break;
        }

        case SHAPE_T::CIRCLE:
        {
            int r = s->GetRadius();

            for( int k = 0; k <= 32; k++ )
            {
                double a = 2 * M_PI * k / 32;
                pts.push_back( s->GetCenter()
                               + VECTOR2I( (int) std::lround( r * std::cos( a ) ),
                                           (int) std::lround( r * std::sin( a ) ) ) );
            }

            break;
        }

        case SHAPE_T::RECTANGLE:
            pts = s->GetRectCorners();

            if( !pts.empty() )
                pts.push_back( pts.front() );

            break;

        case SHAPE_T::POLY:
            if( s->GetPolyShape().OutlineCount() )
            {
                for( const VECTOR2I& p : s->GetPolyShape().Outline( 0 ).CPoints() )
                    pts.push_back( p );

                if( !pts.empty() )
                    pts.push_back( pts.front() );
            }

            break;

        default:
        {
            SHAPE_POLY_SET poly;
            s->TransformShapeToPolygon( poly, s->GetLayer(), 0, pcbIUScale.mmToIU( 0.05 ), ERROR_INSIDE );

            if( poly.OutlineCount() )
            {
                for( const VECTOR2I& p : poly.Outline( 0 ).CPoints() )
                    pts.push_back( p );

                if( !pts.empty() )
                    pts.push_back( pts.front() );
            }

            break;
        }
        }

        for( size_t k = 0; k + 1 < pts.size(); k++ )
        {
            double ax = r6( mm( pts[k].x ) ), ay = r6( mm( pts[k].y ) );
            double bx = r6( mm( pts[k + 1].x ) ), by = r6( mm( pts[k + 1].y ) );
            lines.push_back( { ax, ay, bx, by, layer } );

            if( layer == "Edge.Cuts" )
            {
                x0 = std::min( { x0, ax, bx } );
                y0 = std::min( { y0, ay, by } );
                x1 = std::max( { x1, ax, bx } );
                y1 = std::max( { y1, ay, by } );
            }
        }
    }

    for( FOOTPRINT* fp : aPanel->Footprints() )
    {
        if( fp->GetFPID().GetLibNickname() != "Panel" )
            continue;

        for( PAD* pad : fp->Pads() )
        {
            holes.push_back( { r6( mm( pad->GetPosition().x ) ), r6( mm( pad->GetPosition().y ) ),
                               r6( mm( pad->GetSize( PADSTACK::ALL_LAYERS ).x ) / 2 ) } );
        }
    }

    return { { "lines", lines }, { "holes", holes }, { "box", { x0, y0, x1, y1 } } };
}


json PanelizeJson( const BOARD* aBoard, const json& aRequest )
{
    PANEL_OPTIONS                       o = PanelOptionsFromJson( aRequest );
    std::vector<PANEL_SOURCE>           sources;
    std::vector<std::unique_ptr<BOARD, void ( * )( BOARD* )>> owned;

    if( aRequest.contains( "boards" ) && aRequest["boards"].is_array() && !aRequest["boards"].empty() )
    {
        for( const json& b : aRequest["boards"] )
        {
            PANEL_SOURCE s;
            s.nx = b.value( "nx", 1 );
            s.ny = b.value( "ny", 1 );
            s.yinyang = b.value( "yinyang", false );
            s.name = b.value( "name", std::string() );

            if( b.contains( "text" ) && b["text"].is_string() && !b["text"].get<std::string>().empty() )
            {
                owned.emplace_back( parseBoardText( b["text"].get<std::string>() ), &freeBoard );
                s.board = owned.back().get();
            }
            else
            {
                s.board = aBoard;
            }

            if( s.name.empty() )
                s.name = "Board " + std::to_string( sources.size() + 1 );

            sources.push_back( s );
        }
    }
    else
    {
        if( !aBoard )
            throw ANALYSIS_ERROR( "No board is open." );

        PANEL_SOURCE s;
        s.board = aBoard;
        s.nx = aRequest.value( "nx", 2 );
        s.ny = aRequest.value( "ny", 2 );
        s.yinyang = aRequest.value( "yinyang", false );
        s.name = aRequest.value( "board_name", std::string( "Board" ) );
        sources.push_back( s );
    }

    for( const PANEL_SOURCE& s : sources )
    {
        if( !s.board )
            throw ANALYSIS_ERROR( "No board is open." );
    }

    PANEL_RESULT r = Panelize( sources, o );
    json         out = PanelReportJson( r, sources );

    if( aRequest.value( "text", true ) )
        out["text"] = BoardText( r.panel.get() );

    if( aRequest.value( "preview", true ) )
        out["preview"] = PanelPreviewJson( r.panel.get() );

    return out;
}

} // namespace ANALYSIS
