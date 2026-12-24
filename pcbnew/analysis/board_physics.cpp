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

#include "board_physics.h"

#include <algorithm>
#include <cmath>
#include <regex>
#include <sstream>

#include <base_units.h>
#include <board.h>
#include <board_design_settings.h>
#include <board_stackup_manager/board_stackup.h>
#include <footprint.h>
#include <pad.h>
#include <padstack.h>
#include <pcb_field.h>
#include <pcb_track.h>
#include <trigo.h>
#include <zone.h>
#include <geometry/shape_poly_set.h>

namespace ANALYSIS
{

static inline double mm( int aIU )
{
    return pcbIUScale.IUTomm( aIU );
}

double R2( double v ) { return std::round( v * 100 ) / 100; }
double R3( double v ) { return std::round( v * 1000 ) / 1000; }


std::string Num( double v, int aDecimals )
{
    if( !std::isfinite( v ) )
        return "-";

    std::ostringstream ss;
    ss.setf( std::ios::fixed );
    ss.precision( aDecimals );
    ss << v;
    std::string s = ss.str();

    if( s.find( '.' ) != std::string::npos )
    {
        while( !s.empty() && s.back() == '0' )
            s.pop_back();

        if( !s.empty() && s.back() == '.' )
            s.pop_back();
    }

    if( s == "-0" )
        s = "0";

    return s;
}


std::string Bare( const std::string& aNet )
{
    return !aNet.empty() && aNet[0] == '/' ? aNet.substr( 1 ) : aNet;
}


bool IsGround( const std::string& aNet )
{
    static const std::regex gnd( R"(^/?(GND|AGND|DGND|PGND|GNDA|GNDD|GNDPWR|VSS|EARTH|0)$)", std::regex::icase );
    static const std::regex gnd2( R"(^/?(A|D|P)?GND[_\-A-Z0-9]*$)", std::regex::icase );
    return std::regex_search( aNet, gnd ) || std::regex_search( aNet, gnd2 );
}


bool IsSupply( const std::string& aNet )
{
    static const std::regex sup(
            R"(^/?(.*/)?(A|D|P)?(GND|VSS|VEE)\w*$|^/?(.*/)?[+-]?\d+(V\d*|\.\d+V)\w*$|^/?(.*/)?(VCC|VDD|VBUS|VBAT|VIN|VSYS|VPP|VAA|VREF|VOUT|VTT|V\d+V\d*|PWR|\+BATT|-BATT)\w*$)",
            std::regex::icase );
    static const std::regex notSup( R"((_|\b)(EN|SENSE|SNS|FB|PG|OK|DET|MON|ADC)\w*$)", std::regex::icase );
    return std::regex_search( aNet, sup ) && !std::regex_search( aNet, notSup );
}


double VoltsOf( const std::string& aNet )
{
    std::string n = Bare( aNet );
    std::transform( n.begin(), n.end(), n.begin(), []( unsigned char c ) { return std::toupper( c ); } );
    std::smatch m;

    if( std::regex_search( n, m, std::regex( R"((\d+)V(\d+))" ) ) )
        return std::stod( m[1].str() + "." + m[2].str() );

    if( std::regex_search( n, m, std::regex( R"((\d+(?:\.\d+)?)\s*V\b)" ) )
        || std::regex_search( n, m, std::regex( R"((\d+(?:\.\d+)?)V)" ) ) )
        return std::stod( m[1].str() );

    if( std::regex_search( n, std::regex( "VBUS|USB" ) ) )
        return 5;

    if( std::regex_search( n, std::regex( "VBAT|BATT" ) ) )
        return 3.7;

    return -1;
}


const CU_LAYER* STACK::Cu( const std::string& aName ) const
{
    for( const CU_LAYER& c : cu )
    {
        if( c.name == aName )
            return &c;
    }

    return nullptr;
}


std::string PHYS_PAD::Name( const PHYSICS& aPhys ) const
{
    return ( fp >= 0 ? aPhys.footprints[fp].ref : std::string( "?" ) ) + "." + number;
}


std::string PHYS_FP::Field( const std::string& aRegex ) const
{
    std::regex re( aRegex, std::regex::icase );

    for( const auto& [k, v] : fields )
    {
        std::string key = k;
        key.erase( 0, key.find_first_not_of( " \t" ) );
        key.erase( key.find_last_not_of( " \t" ) + 1 );
        std::string val = v;
        val.erase( 0, val.find_first_not_of( " \t" ) );

        if( !val.empty() && std::regex_match( key, re ) )
            return v;
    }

    return "";
}


PT PHYS_TRACK::At( double u ) const
{
    if( arc )
    {
        double a = a0 + sweep * u;
        return { cx + r * std::cos( a ), cy + r * std::sin( a ) };
    }

    return { x1 + ( x2 - x1 ) * u, y1 + ( y2 - y1 ) * u };
}


double PHYS_TRACK::Length() const
{
    if( arc )
        return r * std::abs( sweep );

    return std::hypot( x2 - x1, y2 - y1 );
}


void PHYS_TRACK::Nearest( double x, double y, double& u, PT& p, double& d ) const
{
    if( !arc )
    {
        double vx = x2 - x1, vy = y2 - y1, l2 = vx * vx + vy * vy;
        u = l2 > 0 ? std::clamp( ( ( x - x1 ) * vx + ( y - y1 ) * vy ) / l2, 0.0, 1.0 ) : 0;
        p = { x1 + vx * u, y1 + vy * u };
        d = std::hypot( p.x - x, p.y - y );
        return;
    }

    // the nearest of 96 samples, then a golden-section search between its neighbours
    double bu = 0, bd = INFINITY;

    for( int i = 0; i <= 96; i++ )
    {
        PT     q = At( i / 96.0 );
        double dd = std::hypot( q.x - x, q.y - y );

        if( dd < bd )
        {
            bd = dd;
            bu = i / 96.0;
        }
    }

    double lo = std::max( 0.0, bu - 1 / 96.0 ), hi = std::min( 1.0, bu + 1 / 96.0 );
    const double gr = ( std::sqrt( 5.0 ) - 1 ) / 2;
    auto dAt = [&]( double uu )
    {
        PT q = At( uu );
        return std::hypot( q.x - x, q.y - y );
    };

    for( int k = 0; k < 40; k++ )
    {
        double a = hi - gr * ( hi - lo ), b = lo + gr * ( hi - lo );

        if( dAt( a ) < dAt( b ) )
            hi = b;
        else
            lo = a;
    }

    u = ( lo + hi ) / 2;
    p = At( u );
    d = std::hypot( p.x - x, p.y - y );
}


int PHYSICS::LayerIndex( const std::string& aName ) const
{
    for( size_t i = 0; i < copper.size(); i++ )
    {
        if( copper[i].name == aName )
            return (int) i;
    }

    return -1;
}


static RINGS ringsOf( const SHAPE_POLY_SET& aSet )
{
    RINGS out;

    for( int i = 0; i < aSet.OutlineCount(); i++ )
    {
        for( int h = -1; h < aSet.HoleCount( i ); h++ )
        {
            const SHAPE_LINE_CHAIN& c = h < 0 ? aSet.COutline( i ) : aSet.CHole( i, h );
            RING r;
            r.reserve( c.PointCount() );

            for( int k = 0; k < c.PointCount(); k++ )
                r.push_back( { mm( c.CPoint( k ).x ), mm( c.CPoint( k ).y ) } );

            if( r.size() >= 3 )
                out.push_back( std::move( r ) );
        }
    }

    return out;
}


const RINGS& PHYSICS::PadRings( int aPad, int aLayer ) const
{
    auto key = std::make_pair( aPad, aLayer );
    auto it = padRingCache.find( key );

    if( it != padRingCache.end() )
        return it->second;

    RINGS&          out = padRingCache[key];
    const PHYS_PAD& p = pads[aPad];

    if( aLayer >= 0 && aLayer < (int) p.on.size() && p.on[aLayer] && p.pad )
    {
        SHAPE_POLY_SET buf;
        p.pad->TransformShapeToPolygon( buf, copper[aLayer].id, 0, pcbIUScale.mmToIU( 0.005 ), ERROR_INSIDE );
        out = ringsOf( buf );
    }

    return out;
}


static STACK readStack( const BOARD* aBoard, const std::vector<PCB_LAYER_ID>& aCopper )
{
    STACK                        s;
    const BOARD_DESIGN_SETTINGS& bds = aBoard->GetDesignSettings();
    BOARD_STACKUP                own;
    const BOARD_STACKUP*         st = &bds.GetStackupDescriptor();

    bool has = bds.m_HasStackup;
    int  cuCount = 0;

    for( BOARD_STACKUP_ITEM* it : st->GetList() )
    {
        if( it->GetType() == BS_ITEM_TYPE_COPPER )
            cuCount++;
    }

    if( !has || cuCount != (int) aCopper.size() )
    {
        own.BuildDefaultStackupList( &bds, (int) aCopper.size() );
        st = &own;
        s.assumed = true;
    }

    double      z = 0;
    int         dn = 0;
    std::string text;

    for( BOARD_STACKUP_ITEM* it : st->GetList() )
    {
        if( it->GetType() == BS_ITEM_TYPE_COPPER )
        {
            CU_LAYER c;
            c.id = it->GetBrdLayerId();
            c.name = BOARD::GetStandardLayerName( c.id ).ToStdString();
            c.t = it->GetThickness() > 0 ? mm( it->GetThickness() ) : 0.035;
            c.z = z;
            c.index = (int) s.cu.size();
            z += c.t;
            text += ( text.empty() ? "" : ", " ) + c.name + " " + Num( c.t );
            s.cu.push_back( c );
        }
        else if( it->GetType() == BS_ITEM_TYPE_DIELECTRIC )
        {
            for( int k = 0; k < std::max( 1, it->GetSublayersCount() ); k++ )
            {
                DIEL_LAYER d;
                d.name = "dielectric " + std::to_string( ++dn );
                d.t = mm( it->GetThickness( k ) );
                d.er = it->GetEpsilonR( k ) > 0 ? it->GetEpsilonR( k ) : 4.4;
                d.tand = it->GetLossTangent( k );
                d.z = z;
                z += d.t;
                text += ", " + d.name + " " + Num( d.t ) + " er " + Num( d.er, 2 );
                s.diel.push_back( d );
            }
        }
    }

    s.total = z;
    s.text = text;
    return s;
}


std::unique_ptr<PHYSICS> ReadBoard( const BOARD* aBoard )
{
    auto phys = std::make_unique<PHYSICS>();
    phys->board = aBoard;

    std::vector<PCB_LAYER_ID> cuIds;

    for( PCB_LAYER_ID l : aBoard->GetEnabledLayers().CuStack() )
        cuIds.push_back( l );

    phys->stack = readStack( aBoard, cuIds );
    phys->thickness = mm( aBoard->GetDesignSettings().GetBoardThickness() );

    // the board's copper layers in its order; their thickness and height from the stackup
    std::map<PCB_LAYER_ID, int> idx;

    for( PCB_LAYER_ID l : cuIds )
    {
        CU_LAYER c;
        c.id = l;
        c.name = BOARD::GetStandardLayerName( l ).ToStdString();
        c.index = (int) phys->copper.size();

        if( const CU_LAYER* sc = phys->stack.Cu( c.name ) )
        {
            c.t = sc->t;
            c.z = sc->z;
        }

        idx[l] = c.index;
        phys->copper.push_back( c );
    }

    const int L = (int) phys->copper.size();

    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        PHYS_FP f;
        f.ref = fp->GetReference().ToStdString();
        f.value = fp->GetValue().ToStdString();
        f.lib = fp->GetFPID().Format().wx_str();
        f.x = mm( fp->GetPosition().x );
        f.y = mm( fp->GetPosition().y );
        f.back = fp->GetLayer() == B_Cu;
        f.dnp = fp->IsDNP();

        for( PCB_FIELD* fld : fp->GetFields() )
        {
            if( fld )
                f.fields.emplace_back( fld->GetName().ToStdString(), fld->GetText().ToStdString() );
        }

        int fi = (int) phys->footprints.size();

        for( PAD* pad : fp->Pads() )
        {
            if( pad->GetAttribute() == PAD_ATTRIB::NPTH )
            {
                VECTOR2I nsz = pad->GetSize( pad->GetPrincipalLayer() );
                f.npth.push_back( { mm( pad->GetPosition().x ), mm( pad->GetPosition().y ), mm( nsz.x ),
                                    mm( nsz.y ) } );
                continue;
            }

            PHYS_PAD p;
            p.pad = pad;
            p.fp = fi;
            p.number = pad->GetNumber().ToStdString();
            p.net = pad->GetNetCode() > 0 ? pad->GetNetname().ToStdString() : std::string();
            p.pinFunction = pad->GetPinFunction().ToStdString();
            p.pinType = pad->GetPinType().ToStdString();
            p.x = mm( pad->GetPosition().x );
            p.y = mm( pad->GetPosition().y );
            VECTOR2I sz = pad->GetSize( pad->GetPrincipalLayer() );
            p.w = mm( sz.x );
            p.h = mm( sz.y );
            p.thruHole = pad->GetAttribute() == PAD_ATTRIB::PTH;

            if( p.thruHole )
                p.drill = mm( std::min( pad->GetDrillSize().x, pad->GetDrillSize().y ) );

            p.on.assign( L, false );

            for( int li = 0; li < L; li++ )
                p.on[li] = pad->IsOnLayer( phys->copper[li].id );

            f.pads.push_back( (int) phys->pads.size() );
            phys->pads.push_back( std::move( p ) );
        }

        phys->footprints.push_back( std::move( f ) );
    }

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        if( t->Type() == PCB_VIA_T )
        {
            PCB_VIA*     v = static_cast<PCB_VIA*>( t );
            PCB_LAYER_ID top, bot;
            v->LayerPair( &top, &bot );

            if( !idx.count( top ) || !idx.count( bot ) )
                continue;

            PHYS_VIA pv;
            pv.net = v->GetNetCode() > 0 ? v->GetNetname().ToStdString() : std::string();
            pv.x = mm( v->GetPosition().x );
            pv.y = mm( v->GetPosition().y );
            pv.size = mm( v->GetWidth( top ) );
            pv.drill = mm( v->GetDrillValue() );
            pv.id = v->m_Uuid.AsStdString();

            auto drillOf = [&]( const PADSTACK::DRILL_PROPS& d, const char* aKey )
            {
                if( d.size.x <= 0 || d.start == UNDEFINED_LAYER )
                    return;

                PHYS_BACKDRILL b;
                b.key = aKey;
                b.size = mm( d.size.x );
                b.start = BOARD::GetStandardLayerName( d.start ).ToStdString();
                b.end = BOARD::GetStandardLayerName( d.end ).ToStdString();
                pv.backdrills.push_back( b );
            };

            drillOf( v->Padstack().SecondaryDrill(), "backdrill" );
            drillOf( v->Padstack().TertiaryDrill(), "tertiary_drill" );

            for( int li = std::min( idx[top], idx[bot] ); li <= std::max( idx[top], idx[bot] ); li++ )
                pv.layers.push_back( li );

            phys->vias.push_back( std::move( pv ) );
            continue;
        }

        if( !idx.count( t->GetLayer() ) )
            continue;

        PHYS_TRACK pt;
        pt.net = t->GetNetCode() > 0 ? t->GetNetname().ToStdString() : std::string();
        pt.li = idx[t->GetLayer()];
        pt.w = mm( t->GetWidth() );
        pt.x1 = mm( t->GetStart().x );
        pt.y1 = mm( t->GetStart().y );
        pt.x2 = mm( t->GetEnd().x );
        pt.y2 = mm( t->GetEnd().y );

        if( t->Type() == PCB_ARC_T )
        {
            PCB_ARC* a = static_cast<PCB_ARC*>( t );
            VECTOR2D s( pt.x1, pt.y1 ), e( pt.x2, pt.y2 ), m( mm( a->GetMid().x ), mm( a->GetMid().y ) );
            // the centre in internal units: CalcArcCenter on millimetre doubles loses the small arcs (a 0.8 mm
            // radius came back as a half circle on its chord)
            VECTOR2I ci = a->GetCenter();
            VECTOR2D c( mm( ci.x ), mm( ci.y ) );
            pt.cx = c.x;
            pt.cy = c.y;
            pt.r = std::hypot( s.x - c.x, s.y - c.y );

            if( pt.r > 1e-6 && std::isfinite( pt.r ) )
            {
                pt.arc = true;
                pt.a0 = std::atan2( s.y - c.y, s.x - c.x );
                double a1 = std::atan2( e.y - c.y, e.x - c.x );
                double am = std::atan2( m.y - c.y, m.x - c.x );
                double sw = a1 - pt.a0;

                while( sw <= 0 )
                    sw += 2 * M_PI;

                // the positive sweep holds the mid point, or the arc goes the other way round
                double dm = am - pt.a0;

                while( dm < 0 )
                    dm += 2 * M_PI;

                pt.sweep = dm <= sw ? sw : sw - 2 * M_PI;
            }
        }

        phys->tracks.push_back( std::move( pt ) );
    }

    auto addZone = [&]( const ZONE* z )
    {
        if( z->GetIsRuleArea() )
        {
            // a keep-out: its outlines on its copper layers (si_check: antennas, planes voided on purpose)
            PHYS_KEEPOUT k;
            k.on.assign( L, false );

            for( PCB_LAYER_ID l : z->GetLayerSet().CuStack() )
            {
                if( idx.count( l ) )
                    k.on[idx[l]] = true;
            }

            k.noPour = z->GetDoNotAllowZoneFills();
            k.noTracks = z->GetDoNotAllowTracks();

            for( int i = 0; z->Outline() && i < z->Outline()->OutlineCount(); i++ )
            {
                const SHAPE_LINE_CHAIN& c = z->Outline()->COutline( i );
                PHYS_KEEPOUT            one = k;
                one.x0 = one.y0 = INFINITY;
                one.x1 = one.y1 = -INFINITY;

                for( int q = 0; q < c.PointCount(); q++ )
                {
                    PT p{ mm( c.CPoint( q ).x ), mm( c.CPoint( q ).y ) };
                    one.pts.push_back( p );
                    one.x0 = std::min( one.x0, p.x );
                    one.y0 = std::min( one.y0, p.y );
                    one.x1 = std::max( one.x1, p.x );
                    one.y1 = std::max( one.y1, p.y );
                }

                if( one.pts.size() >= 3 )
                    phys->keepouts.push_back( std::move( one ) );
            }

            return;
        }

        bool onCopper = false;

        for( PCB_LAYER_ID l : z->GetLayerSet().CuStack() )
        {
            if( !idx.count( l ) )
                continue;

            onCopper = true;

            if( !z->IsFilled() || !z->HasFilledPolysForLayer( l ) )
                continue;

            std::shared_ptr<SHAPE_POLY_SET> polys = z->GetFilledPolysList( l );

            if( !polys || polys->OutlineCount() == 0 )
                continue;

            PHYS_FILL f;
            f.net = z->GetNetCode() > 0 ? z->GetNetname().ToStdString() : std::string();
            f.li = idx[l];
            f.rings = ringsOf( *polys );
            phys->fills.push_back( std::move( f ) );
        }

        if( onCopper && !z->IsFilled() )
            phys->unfilledZones++;
    };

    for( const ZONE* z : aBoard->Zones() )
        addZone( z );

    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        for( const ZONE* z : fp->Zones() )
            addZone( z );
    }

    SHAPE_POLY_SET outline;

    if( const_cast<BOARD*>( aBoard )->GetBoardPolygonOutlines( outline, false ) && outline.OutlineCount() )
        phys->outline = ringsOf( outline );

    return phys;
}


// ---------------------------------------------------------------- numerics

void RasterRings( const RINGS& aRings, const GRID& g, std::vector<uint8_t>& bits )
{
    const int    NX = g.nx * S, NY = g.ny * S;
    const double hs = g.h / S;
    double       ymin = INFINITY, ymax = -INFINITY;

    for( const RING& r : aRings )
    {
        for( const PT& p : r )
        {
            ymin = std::min( ymin, p.y );
            ymax = std::max( ymax, p.y );
        }
    }

    if( !std::isfinite( ymin ) )
        return;

    int j0 = std::max( 0, (int) std::floor( ( ymin - g.y0 ) / hs - 0.5 ) );
    int j1 = std::min( NY - 1, (int) std::ceil( ( ymax - g.y0 ) / hs ) );
    std::vector<double> xs;

    for( int j = j0; j <= j1; j++ )
    {
        double y = g.y0 + ( j + 0.5 ) * hs;
        xs.clear();

        for( const RING& r : aRings )
        {
            size_t n = r.size();

            for( size_t i = 0; i < n; i++ )
            {
                const PT& a = r[i];
                const PT& b = r[( i + 1 ) % n];

                if( ( a.y > y ) != ( b.y > y ) )
                    xs.push_back( a.x + ( y - a.y ) * ( b.x - a.x ) / ( b.y - a.y ) );
            }
        }

        if( xs.size() < 2 )
            continue;

        std::sort( xs.begin(), xs.end() );

        for( size_t k = 0; k + 1 < xs.size(); k += 2 )
        {
            int i0 = std::max( 0, (int) std::ceil( ( xs[k] - g.x0 ) / hs - 0.5 ) );
            int i1 = std::min( NX - 1, (int) std::floor( ( xs[k + 1] - g.x0 ) / hs - 0.5 ) );

            for( int i = i0; i <= i1; i++ )
                bits[(size_t) j * NX + i] = 1;
        }
    }
}


static bool insideRing( const RING& pts, double x, double y )
{
    bool c = false;

    for( size_t i = 0, j = pts.size() - 1; i < pts.size(); j = i++ )
    {
        const PT& a = pts[i];
        const PT& b = pts[j];

        if( ( a.y > y ) != ( b.y > y ) && x < ( b.x - a.x ) * ( y - a.y ) / ( b.y - a.y ) + a.x )
            c = !c;
    }

    return c;
}


bool InRings( const RINGS& aRings, double x, double y )
{
    int n = 0;

    for( const RING& r : aRings )
    {
        if( !r.empty() && insideRing( r, x, y ) )
            n++;
    }

    return n % 2 == 1;
}


RING Circle( double cx, double cy, double r, double aErr )
{
    int n = 8;

    if( r > aErr )
        n = std::max( 8, (int) std::ceil( M_PI / std::acos( 1 - aErr / r ) ) );

    n = std::min( n, 360 );
    RING out;

    for( int i = 0; i < n; i++ )
        out.push_back( { cx + r * std::cos( 2 * M_PI * i / n ), cy + r * std::sin( 2 * M_PI * i / n ) } );

    return out;
}


RING Stadium( double x1, double y1, double x2, double y2, double w )
{
    double r = w / 2, a = std::atan2( y2 - y1, x2 - x1 );
    RING   out;
    const int n = 8;

    for( int i = 0; i <= n; i++ )
    {
        double t = a - M_PI / 2 + M_PI * i / n;
        out.push_back( { x2 + r * std::cos( t ), y2 + r * std::sin( t ) } );
    }

    for( int i = 0; i <= n; i++ )
    {
        double t = a + M_PI / 2 + M_PI * i / n;
        out.push_back( { x1 + r * std::cos( t ), y1 + r * std::sin( t ) } );
    }

    return out;
}


PCG_RESULT Pcg( const std::vector<int>& rs, const std::vector<int>& ci, const std::vector<double>& cv,
                const std::vector<double>& diag, const std::vector<double>& b, std::vector<double>& x )
{
    const int  n = (int) b.size();
    PCG_RESULT res;

    if( !n )
        return res;

    std::vector<double> r( n ), z( n ), p( n ), q( n );

    auto mul = [&]( const std::vector<double>& v, std::vector<double>& out )
    {
        for( int i = 0; i < n; i++ )
        {
            double s = 0;

            for( int k = rs[i]; k < rs[i + 1]; k++ )
                s += cv[k] * v[ci[k]];

            out[i] = s;
        }
    };

    auto prec = [&]( const std::vector<double>& v, std::vector<double>& out )
    {
        // (D + L) y = v; then (D + U) z = D y
        for( int i = 0; i < n; i++ )
        {
            double s = v[i];

            for( int k = rs[i]; k < rs[i + 1]; k++ )
            {
                int c = ci[k];

                if( c >= i )
                    break;

                s -= cv[k] * out[c];
            }

            out[i] = s / diag[i];
        }

        for( int i = n - 1; i >= 0; i-- )
        {
            double s = diag[i] * out[i];

            for( int k = rs[i + 1] - 1; k >= rs[i]; k-- )
            {
                int c = ci[k];

                if( c <= i )
                    break;

                s -= cv[k] * out[c];
            }

            out[i] = s / diag[i];
        }
    };

    double bn = 0;

    for( int i = 0; i < n; i++ )
        bn += b[i] * b[i];

    bn = std::sqrt( bn );

    if( bn == 0 )
        return res;

    mul( x, q );

    for( int i = 0; i < n; i++ )
        r[i] = b[i] - q[i];

    prec( r, z );
    p = z;
    double rz = 0;

    for( int i = 0; i < n; i++ )
        rz += r[i] * z[i];

    const double tol = 1e-9 * bn;
    const int    maxIt = (int) std::max( 200.0, std::min( 20000.0, 4 * std::sqrt( (double) n ) * 10 ) );
    int          it = 0;
    double       rn = bn;

    for( ; it < maxIt; it++ )
    {
        mul( p, q );
        double pq = 0;

        for( int i = 0; i < n; i++ )
            pq += p[i] * q[i];

        if( !( pq > 0 ) )
            break;

        double a = rz / pq;
        rn = 0;

        for( int i = 0; i < n; i++ )
        {
            x[i] += a * p[i];
            r[i] -= a * q[i];
            rn += r[i] * r[i];
        }

        rn = std::sqrt( rn );

        if( rn < tol )
        {
            it++;
            break;
        }

        prec( r, z );
        double rz2 = 0;

        for( int i = 0; i < n; i++ )
            rz2 += r[i] * z[i];

        double be = rz2 / rz;
        rz = rz2;

        for( int i = 0; i < n; i++ )
            p[i] = z[i] + be * p[i];
    }

    res.iterations = it;
    res.residual = rn / bn;
    return res;
}


double RhoCu( double tc )
{
    return 1.7241e-8 * ( 1 + 0.00393 * ( tc - 20 ) );
}


double Ipc2221Amps( double mm2, double rise, bool inner )
{
    double mil2 = mm2 / ( 0.0254 * 0.0254 );
    return ( inner ? 0.024 : 0.048 ) * std::pow( rise, 0.44 ) * std::pow( mil2, 0.725 );
}


void Ramp( double u, unsigned char& r, unsigned char& g, unsigned char& b )
{
    static const double stops[5][4] = { { 0, 48, 18, 160 },
                                        { 0.25, 30, 136, 229 },
                                        { 0.5, 46, 200, 110 },
                                        { 0.75, 245, 200, 40 },
                                        { 1, 205, 30, 30 } };
    double t = std::clamp( std::isfinite( u ) ? u : 0.0, 0.0, 1.0 );

    for( int i = 1; i < 5; i++ )
    {
        if( t <= stops[i][0] )
        {
            const double* a = stops[i - 1];
            const double* c = stops[i];
            double        f = ( t - a[0] ) / ( c[0] - a[0] );
            r = (unsigned char) std::lround( a[1] + ( c[1] - a[1] ) * f );
            g = (unsigned char) std::lround( a[2] + ( c[2] - a[2] ) * f );
            b = (unsigned char) std::lround( a[3] + ( c[3] - a[3] ) * f );
            return;
        }
    }

    r = 205;
    g = 30;
    b = 30;
}

} // namespace ANALYSIS
