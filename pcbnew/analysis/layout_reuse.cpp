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

#include "layout_reuse.h"
#include "board_physics.h"   // ANALYSIS_ERROR

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <memory>
#include <regex>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <geometry/seg.h>
#include <geometry/shape_circle.h>
#include <geometry/shape_segment.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_track.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr_parser.h>
#include <richio.h>
#include <string_utils.h>

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

constexpr int    MAX_MEMBER_PADS = 8;
constexpr size_t MAX_COPPER = 4000;

double mm( int aIu ) { return aIu / 1e6; }
int    iu( double aMm ) { return (int) std::llround( aMm * 1e6 ); }
double r4( double v ) { return std::round( v * 1e4 ) / 1e4; }

std::string u8( const wxString& s ) { return std::string( s.ToUTF8() ); }

std::string lower( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
    return s;
}

std::string itemName( const FOOTPRINT* fp ) { return u8( fp->GetFPID().GetLibItemName().wx_str() ); }

bool isGround( const std::string& aNet )
{
    static const std::regex GND( R"(^/?([adpsc]?gnd|gnd[a-z0-9_]*|vss[a-z0-9_]*|0v|earth|chassis)$)", std::regex::icase );
    std::string            n = aNet;
    size_t                 slash = n.find_last_of( '/' );

    if( slash != std::string::npos )
        n = n.substr( slash + 1 );

    return std::regex_search( n, GND );
}

bool padLess( const std::string& a, const std::string& b )
{
    return StrNumCmp( wxString::FromUTF8( a ), wxString::FromUTF8( b ) ) < 0;
}

/// The footprint's pads with numbers, keyed "number#k" (k counts pads that share a number, in board order).
std::vector<std::pair<std::string, const PAD*>> numberedPads( const FOOTPRINT* fp )
{
    std::vector<std::pair<std::string, const PAD*>> out;
    std::map<std::string, int>                      seen;

    for( const PAD* p : fp->Pads() )
    {
        std::string n = u8( p->GetNumber() );

        if( n.empty() )
            continue;

        out.emplace_back( n + "#" + std::to_string( seen[n]++ ), p );
    }

    return out;
}

std::string numOf( const std::string& aKey ) { return aKey.substr( 0, aKey.rfind( '#' ) ); }

int uniquePads( const FOOTPRINT* fp )
{
    std::set<std::string> s;

    for( const PAD* p : fp->Pads() )
    {
        if( !p->GetNumber().IsEmpty() )
            s.insert( u8( p->GetNumber() ) );
    }

    return (int) s.size();
}

struct PT
{
    double x = 0, y = 0;
};

json ptJson( const PT& p ) { return json::array( { r4( p.x ), r4( p.y ) } ); }

PT ptOf( const json& j )
{
    PT p;

    if( j.is_array() && j.size() >= 2 && j[0].is_number() && j[1].is_number() )
    {
        p.x = j[0].get<double>();
        p.y = j[1].get<double>();
    }

    return p;
}

PT ptOf( const VECTOR2I& v ) { return { mm( v.x ), mm( v.y ) }; }


// ------------------------------------------------------------------------------------------------ the template

struct TPAD
{
    std::string              key;       ///< "number#k"
    PT                       at;
    std::vector<std::string> anchors;   ///< the chip's pad numbers on this pad's net, sorted
    std::string              net;       ///< the cluster's net key ("" when none)
};

struct TPART
{
    std::string       ref, fpid, item, value;
    bool              flipped = false;
    PT                at;
    double            rot = 0;
    std::vector<TPAD> pads;
};

struct TCOPPER
{
    std::string type;   ///< track | arc | via
    PT          a, b, mid;
    double      width = 0, drill = 0;
    std::string layer, layer2, net, viaType;
};

struct TEMPLATE
{
    std::string          sourceId, sourceName;
    bool                 self = false;
    int                  copperCount = 2;
    TPART                anchor;
    std::vector<TPART>   members;
    std::vector<TCOPPER> copper;
};


json partJson( const TPART& p )
{
    json pads = json::array();

    for( const TPAD& d : p.pads )
        pads.push_back( { { "key", d.key }, { "at", ptJson( d.at ) }, { "anchors", d.anchors }, { "net", d.net } } );

    return { { "ref", p.ref }, { "footprint", p.fpid }, { "item", p.item }, { "value", p.value },
             { "flipped", p.flipped }, { "at", ptJson( p.at ) }, { "rotation", r4( p.rot ) }, { "pads", pads } };
}

TPART partOf( const json& j )
{
    TPART p;
    p.ref = j.value( "ref", std::string() );
    p.fpid = j.value( "footprint", std::string() );
    p.item = j.value( "item", std::string() );
    p.value = j.value( "value", std::string() );
    p.flipped = j.value( "flipped", false );
    p.at = ptOf( j.value( "at", json() ) );
    p.rot = j.value( "rotation", 0.0 );

    for( const json& d : j.value( "pads", json::array() ) )
    {
        TPAD t;
        t.key = d.value( "key", std::string() );
        t.at = ptOf( d.value( "at", json() ) );
        t.net = d.value( "net", std::string() );

        for( const json& a : d.value( "anchors", json::array() ) )
        {
            if( a.is_string() )
                t.anchors.push_back( a.get<std::string>() );
        }

        p.pads.push_back( t );
    }

    return p;
}

json templateJson( const TEMPLATE& t )
{
    json members = json::array(), copper = json::array();

    for( const TPART& m : t.members )
        members.push_back( partJson( m ) );

    for( const TCOPPER& c : t.copper )
    {
        json j = { { "type", c.type }, { "net", c.net } };

        if( c.type == "via" )
        {
            j["at"] = ptJson( c.a );
            j["size"] = r4( c.width );
            j["drill"] = r4( c.drill );
            j["layers"] = json::array( { c.layer, c.layer2 } );
            j["via_type"] = c.viaType;
        }
        else
        {
            j["start"] = ptJson( c.a );
            j["end"] = ptJson( c.b );
            j["width"] = r4( c.width );
            j["layer"] = c.layer;

            if( c.type == "arc" )
                j["mid"] = ptJson( c.mid );
        }

        copper.push_back( j );
    }

    return { { "source", { { "id", t.sourceId }, { "name", t.sourceName }, { "self", t.self } } },
             { "copper_layers", t.copperCount },
             { "anchor", partJson( t.anchor ) },
             { "members", members },
             { "copper", copper } };
}

TEMPLATE templateOf( const json& j )
{
    if( !j.is_object() || !j.contains( "anchor" ) )
        throw ANALYSIS_ERROR( "template is the template of a candidate from an earlier layout_reuse answer." );

    TEMPLATE t;
    json     src = j.value( "source", json::object() );
    t.sourceId = src.value( "id", std::string() );
    t.sourceName = src.value( "name", std::string() );
    t.self = src.value( "self", false );
    t.copperCount = j.value( "copper_layers", 2 );
    t.anchor = partOf( j["anchor"] );

    for( const json& m : j.value( "members", json::array() ) )
        t.members.push_back( partOf( m ) );

    for( const json& c : j.value( "copper", json::array() ) )
    {
        TCOPPER k;
        k.type = c.value( "type", std::string( "track" ) );
        k.net = c.value( "net", std::string() );

        if( k.type == "via" )
        {
            k.a = ptOf( c.value( "at", json() ) );
            k.width = c.value( "size", 0.6 );
            k.drill = c.value( "drill", 0.3 );
            json l = c.value( "layers", json::array() );
            k.layer = l.size() > 0 && l[0].is_string() ? l[0].get<std::string>() : "F.Cu";
            k.layer2 = l.size() > 1 && l[1].is_string() ? l[1].get<std::string>() : "B.Cu";
            k.viaType = c.value( "via_type", std::string( "through" ) );
        }
        else
        {
            k.a = ptOf( c.value( "start", json() ) );
            k.b = ptOf( c.value( "end", json() ) );
            k.mid = ptOf( c.value( "mid", json() ) );
            k.width = c.value( "width", 0.2 );
            k.layer = c.value( "layer", std::string( "F.Cu" ) );
        }

        t.copper.push_back( k );
    }

    return t;
}


// ------------------------------------------------------------------------------------------------ reading a cluster

/// The chip's pad numbers by net code, sorted.
std::map<int, std::vector<std::string>> anchorNets( const FOOTPRINT* aAnchor )
{
    std::map<int, std::set<std::string, decltype( &padLess )>> sets;

    for( const PAD* p : aAnchor->Pads() )
    {
        if( p->GetNetCode() <= 0 || p->GetNumber().IsEmpty() )
            continue;

        sets.try_emplace( p->GetNetCode(), &padLess ).first->second.insert( u8( p->GetNumber() ) );
    }

    std::map<int, std::vector<std::string>> out;

    for( auto& [code, s] : sets )
        out[code] = std::vector<std::string>( s.begin(), s.end() );

    return out;
}

/// Whether a part is a cluster part of the chip: a few pads, one of them on a net of the chip other than ground.
bool wiredToChip( const FOOTPRINT* fp, const FOOTPRINT* aAnchor, const std::map<int, std::vector<std::string>>& aNets )
{
    if( fp == aAnchor )
        return false;

    int n = uniquePads( fp );

    if( n < 1 || n > MAX_MEMBER_PADS || n >= uniquePads( aAnchor ) )
        return false;

    for( const PAD* p : fp->Pads() )
    {
        if( p->GetNetCode() > 0 && aNets.count( p->GetNetCode() ) && !isGround( u8( p->GetNetname() ) ) )
            return true;
    }

    return false;
}

TPART readPart( const FOOTPRINT* fp, const std::map<int, std::vector<std::string>>& aNets,
                const std::map<int, std::string>& aKeys )
{
    TPART p;
    p.ref = u8( fp->GetReference() );
    p.fpid = u8( fp->GetFPID().Format().wx_str() );
    p.item = itemName( fp );
    p.value = u8( fp->GetValue() );
    p.flipped = fp->IsFlipped();
    p.at = ptOf( fp->GetPosition() );
    p.rot = fp->GetOrientation().Normalized().AsDegrees();

    for( const auto& [key, pad] : numberedPads( fp ) )
    {
        TPAD t;
        t.key = key;
        t.at = ptOf( pad->GetPosition() );

        if( auto it = aNets.find( pad->GetNetCode() ); it != aNets.end() && pad->GetNetCode() > 0 )
            t.anchors = it->second;

        if( auto it = aKeys.find( pad->GetNetCode() ); it != aKeys.end() && pad->GetNetCode() > 0 )
            t.net = it->second;

        p.pads.push_back( t );
    }

    return p;
}

BOX2I bodyBox( const FOOTPRINT* fp )
{
    BOX2I b = fp->GetBoundingBox( false );

    if( b.GetWidth() <= 0 || b.GetHeight() <= 0 )
    {
        b = BOX2I( fp->GetPosition(), VECTOR2I( 0, 0 ) );
        b.Inflate( iu( 0.5 ) );
    }

    return b;
}

TEMPLATE readCluster( const BOARD* aBoard, const FOOTPRINT* aAnchor, double aRadius, bool aRouting )
{
    TEMPLATE t;
    t.copperCount = aBoard->GetCopperLayerCount();

    const std::map<int, std::vector<std::string>> nets = anchorNets( aAnchor );
    std::map<int, std::string>                    keys;

    for( const auto& [code, pads] : nets )
        keys[code] = "A:" + pads.front();

    BOX2I nearBox = bodyBox( aAnchor );
    nearBox.Inflate( iu( aRadius ) );

    std::vector<const FOOTPRINT*> members;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( wiredToChip( fp, aAnchor, nets ) && nearBox.Contains( bodyBox( fp ).GetCenter() ) )
            members.push_back( fp );
    }

    std::sort( members.begin(), members.end(),
               []( const FOOTPRINT* a, const FOOTPRINT* b )
               { return StrNumCmp( a->GetReference(), b->GetReference(), CMP_T::IGNORE_CASE ) < 0; } );

    // the nets the parts share among themselves get a key of the first pad on them
    for( const FOOTPRINT* fp : members )
    {
        for( const auto& [key, pad] : numberedPads( fp ) )
        {
            if( pad->GetNetCode() > 0 && !keys.count( pad->GetNetCode() ) )
                keys[pad->GetNetCode()] = "M:" + u8( fp->GetReference() ) + ":" + key;
        }
    }

    t.anchor = readPart( aAnchor, nets, keys );

    for( const FOOTPRINT* fp : members )
        t.members.push_back( readPart( fp, nets, keys ) );

    if( !aRouting )
        return t;

    // ---- the copper among them
    BOX2I region = bodyBox( aAnchor );

    for( const FOOTPRINT* fp : members )
        region.Merge( bodyBox( fp ) );

    region.Inflate( iu( 1.0 ) );

    std::vector<const PAD*> clusterPads;

    for( const PAD* p : aAnchor->Pads() )
        clusterPads.push_back( p );

    for( const FOOTPRINT* fp : members )
    {
        for( const PAD* p : fp->Pads() )
            clusterPads.push_back( p );
    }

    std::vector<const PCB_TRACK*> kept;

    for( const PCB_TRACK* tr : aBoard->Tracks() )
    {
        if( tr->GetNetCode() <= 0 || !keys.count( tr->GetNetCode() ) )
            continue;

        if( tr->Type() == PCB_VIA_T ? region.Contains( tr->GetPosition() )
                                    : region.Contains( tr->GetStart() ) && region.Contains( tr->GetEnd() ) )
        {
            kept.push_back( tr );
        }
    }

    // cut away what is left hanging: a track end that meets nothing of the cluster, a via no track reaches
    auto touches = [&]( const PCB_TRACK* aSelf, const VECTOR2I& aPt, int aHalf ) -> bool
    {
        for( const PAD* p : clusterPads )
        {
            if( p->GetNetCode() == aSelf->GetNetCode() && p->HitTest( aPt, aHalf ) )
                return true;
        }

        for( const PCB_TRACK* o : kept )
        {
            if( o == aSelf || o->GetNetCode() != aSelf->GetNetCode() )
                continue;

            if( o->Type() == PCB_VIA_T )
            {
                const PCB_VIA* v = static_cast<const PCB_VIA*>( o );
                PCB_LAYER_ID   top, bot;
                v->LayerPair( &top, &bot );

                if( ( aPt - v->GetPosition() ).EuclideanNorm() <= v->GetWidth( top ) / 2 + aHalf )
                    return true;

                continue;
            }

            int reach = std::max( o->GetWidth() / 2, aHalf );

            if( ( aPt - o->GetStart() ).EuclideanNorm() <= reach || ( aPt - o->GetEnd() ).EuclideanNorm() <= reach )
                return true;

            if( o->Type() == PCB_TRACE_T && SEG( o->GetStart(), o->GetEnd() ).Distance( aPt ) <= o->GetWidth() / 2 )
                return true;
        }

        return false;
    };

    for( bool changed = true; changed; )
    {
        changed = false;

        for( size_t i = 0; i < kept.size(); )
        {
            const PCB_TRACK* tr = kept[i];
            bool             ok;

            if( tr->Type() == PCB_VIA_T )
            {
                const PCB_VIA* v = static_cast<const PCB_VIA*>( tr );
                PCB_LAYER_ID   top, bot;
                v->LayerPair( &top, &bot );
                ok = false;

                for( const PCB_TRACK* o : kept )
                {
                    if( o != tr && o->Type() != PCB_VIA_T && o->GetNetCode() == tr->GetNetCode()
                        && ( ( o->GetStart() - v->GetPosition() ).EuclideanNorm() <= v->GetWidth( top ) / 2
                             || ( o->GetEnd() - v->GetPosition() ).EuclideanNorm() <= v->GetWidth( top ) / 2 ) )
                    {
                        ok = true;
                        break;
                    }
                }

                for( const PAD* p : clusterPads )
                    ok = ok || ( p->GetNetCode() == tr->GetNetCode() && p->HitTest( v->GetPosition() ) );
            }
            else
            {
                ok = touches( tr, tr->GetStart(), tr->GetWidth() / 2 ) && touches( tr, tr->GetEnd(), tr->GetWidth() / 2 );
            }

            if( ok )
            {
                i++;
            }
            else
            {
                kept.erase( kept.begin() + i );
                changed = true;
            }
        }
    }

    if( kept.size() > MAX_COPPER )
        kept.resize( MAX_COPPER );

    for( const PCB_TRACK* tr : kept )
    {
        TCOPPER c;
        c.net = keys[tr->GetNetCode()];

        if( tr->Type() == PCB_VIA_T )
        {
            const PCB_VIA* v = static_cast<const PCB_VIA*>( tr );
            PCB_LAYER_ID   top, bot;
            v->LayerPair( &top, &bot );
            c.type = "via";
            c.a = ptOf( v->GetPosition() );
            c.width = mm( v->GetWidth( top ) );
            c.drill = mm( v->GetDrillValue() );
            c.layer = u8( aBoard->GetLayerName( top ) );
            c.layer2 = u8( aBoard->GetLayerName( bot ) );
            c.viaType = v->GetViaType() == VIATYPE::THROUGH ? "through"
                        : v->GetViaType() == VIATYPE::MICROVIA ? "micro"
                        : v->GetViaType() == VIATYPE::BURIED   ? "buried"
                                                               : "blind";
            // the board's own name of a layer can be a user name: the template keeps KiCad's canonical names
            c.layer = u8( LSET::Name( top ) );
            c.layer2 = u8( LSET::Name( bot ) );
        }
        else
        {
            c.type = tr->Type() == PCB_ARC_T ? "arc" : "track";
            c.a = ptOf( tr->GetStart() );
            c.b = ptOf( tr->GetEnd() );
            c.width = mm( tr->GetWidth() );
            c.layer = u8( LSET::Name( tr->GetLayer() ) );

            if( tr->Type() == PCB_ARC_T )
                c.mid = ptOf( static_cast<const PCB_ARC*>( tr )->GetMid() );
        }

        t.copper.push_back( c );
    }

    return t;
}


// ------------------------------------------------------------------------------------------------ applying it

/// A rigid transform, mirrored in x first when `mirror`.
struct XFORM
{
    bool   mirror = false;
    double c = 1, s = 0;   ///< cos and sin of the turn (y down, as the board's coordinates)
    PT     from, to;       ///< the centroids

    PT operator()( const PT& p ) const
    {
        double x = ( mirror ? -p.x : p.x ), y = p.y;
        double fx = ( mirror ? -from.x : from.x ), fy = from.y;
        x -= fx;
        y -= fy;
        return { to.x + x * c - y * s, to.y + x * s + y * c };
    }
};

/// The best turn taking points a onto points b (both about their centroids): Kabsch in two dimensions.
double fitTurn( const std::vector<PT>& a, const std::vector<PT>& b, PT& ca, PT& cb )
{
    ca = cb = PT();

    for( size_t i = 0; i < a.size(); i++ )
    {
        ca.x += a[i].x / a.size();
        ca.y += a[i].y / a.size();
        cb.x += b[i].x / b.size();
        cb.y += b[i].y / b.size();
    }

    double cross = 0, dot = 0;

    for( size_t i = 0; i < a.size(); i++ )
    {
        double ax = a[i].x - ca.x, ay = a[i].y - ca.y, bx = b[i].x - cb.x, by = b[i].y - cb.y;
        cross += ax * by - ay * bx;
        dot += ax * bx + ay * by;
    }

    return std::atan2( cross, dot );
}

double rms( const std::vector<PT>& a, const std::vector<PT>& b )
{
    double s = 0;

    for( size_t i = 0; i < a.size(); i++ )
        s += std::pow( a[i].x - b[i].x, 2 ) + std::pow( a[i].y - b[i].y, 2 );

    return a.empty() ? 0 : std::sqrt( s / a.size() );
}

struct CAND
{
    const FOOTPRINT*                          fp = nullptr;
    std::map<std::string, std::vector<std::string>> anchors;   ///< pad key -> the chip's pads on its net
    int                                       pads = 0;
};

/// The layer of a template on this board ("" when this board has no such layer).
std::string mapLayer( const BOARD* aBoard, const std::string& aName, bool aMirror, int aSourceCount )
{
    std::string name = aName;
    int         inner = -1;

    if( name.size() > 4 && name.rfind( "In", 0 ) == 0 && name.substr( name.size() - 3 ) == ".Cu" )
        inner = std::atoi( name.c_str() + 2 );

    if( aMirror )
    {
        if( name == "F.Cu" )
            name = "B.Cu";
        else if( name == "B.Cu" )
            name = "F.Cu";
        else if( inner > 0 )
            name = "In" + std::to_string( aSourceCount - 1 - inner ) + ".Cu";
    }

    if( inner > 0 || name.rfind( "In", 0 ) == 0 )
    {
        int k = std::atoi( name.c_str() + 2 );

        if( k < 1 || k > aBoard->GetCopperLayerCount() - 2 )
            return "";
    }

    return name;
}

json planOn( const BOARD* aBoard, const FOOTPRINT* aAnchor, const TEMPLATE& t, bool aRouting )
{
    json notes = json::array();

    // ---- the transform from the old board to this one, from the chip's own pads
    std::map<std::string, PT> here;

    for( const auto& [key, pad] : numberedPads( aAnchor ) )
        here[key] = ptOf( pad->GetPosition() );

    std::vector<PT> src, dst;

    for( const TPAD& p : t.anchor.pads )
    {
        if( auto it = here.find( p.key ); it != here.end() )
        {
            src.push_back( p.at );
            dst.push_back( it->second );
        }
    }

    if( src.size() < 2 )
        throw ANALYSIS_ERROR( "The chips have fewer than two pads in common, so the old layout cannot be lined up with this one." );

    XFORM x;
    x.mirror = t.anchor.flipped != aAnchor->IsFlipped();
    std::vector<PT> msrc = src;

    for( PT& p : msrc )
        p.x = x.mirror ? -p.x : p.x;

    PT     ca, cb;
    double turn = fitTurn( msrc, dst, ca, cb );
    x.c = std::cos( turn );
    x.s = std::sin( turn );
    x.from = { x.mirror ? -ca.x : ca.x, ca.y };
    x.to = cb;

    std::vector<PT> moved;

    for( const PT& p : src )
        moved.push_back( x( p ) );

    double fit = rms( moved, dst );

    if( fit > 0.25 )
    {
        throw ANALYSIS_ERROR( "The chip's pads here do not line up with the old board's (" + std::to_string( r4( fit ) )
                              + " mm apart): it is not the same footprint." );
    }

    // ---- the parts here wired to the chip
    const std::map<int, std::vector<std::string>> nets = anchorNets( aAnchor );
    std::vector<CAND>                             cands;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( !wiredToChip( fp, aAnchor, nets ) )
            continue;

        CAND c;
        c.fp = fp;
        c.pads = uniquePads( fp );

        for( const auto& [key, pad] : numberedPads( fp ) )
        {
            auto it = nets.find( pad->GetNetCode() );
            c.anchors[key] = it != nets.end() && pad->GetNetCode() > 0 ? it->second : std::vector<std::string>();
        }

        cands.push_back( c );
    }

    // ---- which part here takes the place of which part there
    struct OPTION
    {
        size_t                             cand;
        std::map<std::string, std::string> padMap;   ///< template pad key -> pad key here
    };

    auto options = [&]( const TPART& m ) -> std::vector<OPTION>
    {
        std::vector<OPTION> out;
        std::set<std::string> nums;

        for( const TPAD& p : m.pads )
            nums.insert( numOf( p.key ) );

        for( size_t i = 0; i < cands.size(); i++ )
        {
            const CAND& c = cands[i];

            if( c.pads != (int) nums.size() || c.anchors.size() != m.pads.size() )
                continue;

            // pad for pad, and a two-pad part also the other way round
            std::vector<std::map<std::string, std::string>> maps( 1 );

            for( const TPAD& p : m.pads )
                maps[0][p.key] = p.key;

            if( m.pads.size() == 2 )
                maps.push_back( { { m.pads[0].key, m.pads[1].key }, { m.pads[1].key, m.pads[0].key } } );

            for( const auto& map : maps )
            {
                bool ok = true;

                for( const TPAD& p : m.pads )
                {
                    auto it = c.anchors.find( map.at( p.key ) );
                    ok = ok && it != c.anchors.end() && it->second == p.anchors;
                }

                if( ok )
                {
                    out.push_back( { i, map } );
                    break;
                }
            }
        }

        return out;
    };

    std::vector<std::vector<OPTION>> opts;

    for( const TPART& m : t.members )
        opts.push_back( options( m ) );

    std::vector<size_t> order( t.members.size() );

    for( size_t i = 0; i < order.size(); i++ )
        order[i] = i;

    std::stable_sort( order.begin(), order.end(),
                      [&]( size_t a, size_t b ) { return opts[a].size() < opts[b].size(); } );

    std::vector<int>         taken( cands.size(), -1 );
    std::vector<int>         pick( t.members.size(), -1 );
    std::vector<OPTION>      picked( t.members.size() );

    for( size_t mi : order )
    {
        const TPART& m = t.members[mi];
        PT           want = x( m.at );
        double       best = -std::numeric_limits<double>::infinity();

        for( const OPTION& o : opts[mi] )
        {
            if( taken[o.cand] >= 0 )
                continue;

            const FOOTPRINT* fp = cands[o.cand].fp;
            PT               at = ptOf( fp->GetPosition() );
            double           score = ( lower( itemName( fp ) ) == lower( m.item ) ? 4 : 0 )
                                     + ( lower( u8( fp->GetValue() ) ) == lower( m.value ) ? 2 : 0 )
                                     - std::hypot( at.x - want.x, at.y - want.y ) / 1000.0;

            if( score > best )
            {
                best = score;
                pick[mi] = (int) o.cand;
                picked[mi] = o;
            }
        }

        if( pick[mi] >= 0 )
            taken[pick[mi]] = (int) mi;
    }

    // ---- where each part goes: its pads fitted onto where the old board had them
    json                                moves = json::array(), unmatched = json::array(), left = json::array();
    std::set<const FOOTPRINT*>          cluster = { aAnchor };
    std::vector<std::unique_ptr<FOOTPRINT>> placed;
    std::map<std::string, std::string>  netOfKey;   // template net key -> net name here
    std::map<std::string, std::string>  refHere;    // template ref -> ref here

    for( const auto& [code, pads] : nets )
    {
        for( const PAD* p : aAnchor->Pads() )
        {
            if( p->GetNetCode() == code )
            {
                netOfKey["A:" + pads.front()] = u8( p->GetNetname() );
                break;
            }
        }
    }

    // the template's keys name the old chip's pads: a chip pad here on another net than the key's own is
    // looked up by number
    for( const TPAD& p : t.anchor.pads )
    {
        if( p.net.empty() )
            continue;

        for( const PAD* q : aAnchor->Pads() )
        {
            if( u8( q->GetNumber() ) == numOf( p.key ) && q->GetNetCode() > 0 )
            {
                netOfKey[p.net] = u8( q->GetNetname() );
                break;
            }
        }
    }

    int movedCount = 0;

    for( size_t mi = 0; mi < t.members.size(); mi++ )
    {
        const TPART& m = t.members[mi];

        if( pick[mi] < 0 )
        {
            unmatched.push_back( { { "ref", m.ref }, { "footprint", m.fpid }, { "value", m.value },
                                   { "why", opts[mi].empty() ? "no part here is wired to the same pins of the chip"
                                                             : "the parts here wired the same way are taken by others" } } );
            continue;
        }

        const FOOTPRINT* fp = cands[pick[mi]].fp;
        cluster.insert( fp );
        refHere[m.ref] = u8( fp->GetReference() );

        // nets that only the parts share, named by the parts here
        for( const TPAD& p : m.pads )
        {
            if( p.net.empty() || netOfKey.count( p.net ) )
                continue;

            for( const auto& [key, pad] : numberedPads( fp ) )
            {
                if( key == picked[mi].padMap.at( p.key ) && pad->GetNetCode() > 0 )
                    netOfKey[p.net] = u8( pad->GetNetname() );
            }
        }

        std::unique_ptr<FOOTPRINT> c( static_cast<FOOTPRINT*>( fp->Clone() ) );
        bool                       flip = m.flipped != x.mirror;

        if( c->IsFlipped() != flip )
            c->Flip( c->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );

        std::map<std::string, const PAD*> padsHere;

        for( const auto& [key, pad] : numberedPads( c.get() ) )
            padsHere[key] = pad;

        std::vector<PT> want, have;

        for( const TPAD& p : m.pads )
        {
            if( auto it = padsHere.find( picked[mi].padMap.at( p.key ) ); it != padsHere.end() )
            {
                want.push_back( x( p.at ) );
                have.push_back( ptOf( it->second->GetPosition() ) );
            }
        }

        auto padPts = [&]( const FOOTPRINT* f )
        {
            std::vector<PT>                   v;
            std::map<std::string, const PAD*> by;

            for( const auto& [key, pad] : numberedPads( f ) )
                by[key] = pad;

            for( const TPAD& p : m.pads )
            {
                if( auto it = by.find( picked[mi].padMap.at( p.key ) ); it != by.end() )
                    v.push_back( ptOf( it->second->GetPosition() ) );
            }

            return v;
        };

        if( want.size() >= 2 )
        {
            PT     cw, cd;
            double phi = fitTurn( have, want, cw, cd );
            double deg = std::round( phi * 180.0 / M_PI * 1000.0 ) / 1000.0;

            // KiCad turns counter-clockwise on screen with y down: try both senses and keep the one that fits
            std::unique_ptr<FOOTPRINT> a( static_cast<FOOTPRINT*>( c->Clone() ) );
            std::unique_ptr<FOOTPRINT> b( static_cast<FOOTPRINT*>( c->Clone() ) );
            a->Rotate( a->GetPosition(), EDA_ANGLE( -deg, DEGREES_T ) );
            b->Rotate( b->GetPosition(), EDA_ANGLE( deg, DEGREES_T ) );

            auto spread = [&]( const std::vector<PT>& v )
            {
                PT ctr;

                for( const PT& p : v )
                {
                    ctr.x += p.x / v.size();
                    ctr.y += p.y / v.size();
                }

                std::vector<PT> out;

                for( const PT& p : v )
                    out.push_back( { p.x - ctr.x, p.y - ctr.y } );

                return out;
            };

            std::vector<PT> wantRel = spread( want );
            c = rms( spread( padPts( a.get() ) ), wantRel ) <= rms( spread( padPts( b.get() ) ), wantRel ) ? std::move( a )
                                                                                                           : std::move( b );
        }
        else
        {
            // one pad: the part keeps its turn relative to the chip
            double turnDeg = turn * 180.0 / M_PI;
            c->SetOrientation( EDA_ANGLE( x.mirror ? 180.0 - m.rot - turnDeg : m.rot - turnDeg, DEGREES_T ) );
        }

        std::vector<PT> now = padPts( c.get() );
        PT              shift;

        for( size_t i = 0; i < now.size() && i < want.size(); i++ )
        {
            shift.x += ( want[i].x - now[i].x ) / now.size();
            shift.y += ( want[i].y - now[i].y ) / now.size();
        }

        if( now.empty() )
        {
            PT w = x( m.at ), p = ptOf( c->GetPosition() );
            shift = { w.x - p.x, w.y - p.y };
        }

        c->Move( VECTOR2I( iu( shift.x ), iu( shift.y ) ) );

        double residual = rms( padPts( c.get() ), want );
        PT     at = ptOf( c->GetPosition() );
        double rot = c->GetOrientation().Normalized().AsDegrees();
        bool   same = std::abs( at.x - mm( fp->GetPosition().x ) ) < 1e-4 && std::abs( at.y - mm( fp->GetPosition().y ) ) < 1e-4
                    && std::abs( rot - fp->GetOrientation().Normalized().AsDegrees() ) < 1e-3 && c->IsFlipped() == fp->IsFlipped();

        if( fp->IsLocked() )
        {
            notes.push_back( u8( fp->GetReference() ) + " is locked: it is left where it is." );
        }
        else if( !same )
        {
            moves.push_back( { { "ref", u8( fp->GetReference() ) }, { "x", r4( at.x ) }, { "y", r4( at.y ) },
                               { "rotation", r4( rot ) }, { "side", c->IsFlipped() ? "back" : "front" },
                               { "from", m.ref }, { "fit_mm", r4( residual ) } } );
            movedCount++;
        }

        placed.push_back( std::move( c ) );
    }

    for( size_t i = 0; i < cands.size(); i++ )
    {
        if( taken[i] < 0 )
            left.push_back( u8( cands[i].fp->GetReference() ) );
    }

    // ---- parts that would land on others
    json overlaps = json::array();

    for( const auto& c : placed )
    {
        BOX2I b = bodyBox( c.get() );
        b.Inflate( -iu( 0.02 ) );

        for( const FOOTPRINT* o : aBoard->Footprints() )
        {
            if( cluster.count( o ) )
                continue;

            BOX2I ob = bodyBox( o );
            ob.Inflate( -iu( 0.02 ) );

            if( b.Intersects( ob ) && overlaps.size() < 50 )
                overlaps.push_back( { { "ref", u8( c->GetReference() ) }, { "with", u8( o->GetReference() ) } } );
        }
    }

    // ---- the copper
    json tracks = json::array(), vias = json::array(), conflicts = json::array();
    int  skippedNet = 0, skippedLayer = 0, already = 0;

    if( aRouting )
    {
        const int clearance = aBoard->GetDesignSettings().m_MinClearance;

        auto conflictAt = [&]( const SHAPE& aShape, PCB_LAYER_ID aLayer, const std::string& aNet, const PT& aAt )
        {
            if( conflicts.size() >= 50 )
                return;

            for( const PCB_TRACK* o : aBoard->Tracks() )
            {
                if( u8( o->GetNetname() ) == aNet || !o->IsOnLayer( aLayer ) )
                    continue;

                if( o->GetEffectiveShape( aLayer )->Collide( &aShape, clearance ) )
                {
                    conflicts.push_back( { { "net", aNet }, { "layer", u8( LSET::Name( aLayer ) ) }, { "at", ptJson( aAt ) },
                                           { "with", o->Type() == PCB_VIA_T ? "via" : "track" },
                                           { "with_net", u8( o->GetNetname() ) } } );
                    return;
                }
            }

            for( const FOOTPRINT* fp : aBoard->Footprints() )
            {
                if( cluster.count( fp ) )
                    continue;

                for( const PAD* p : fp->Pads() )
                {
                    if( u8( p->GetNetname() ) == aNet || !p->IsOnLayer( aLayer ) )
                        continue;

                    if( p->GetEffectiveShape( aLayer )->Collide( &aShape, clearance ) )
                    {
                        conflicts.push_back( { { "net", aNet }, { "layer", u8( LSET::Name( aLayer ) ) }, { "at", ptJson( aAt ) },
                                               { "with", u8( fp->GetReference() ) + "." + u8( p->GetNumber() ) },
                                               { "with_net", u8( p->GetNetname() ) } } );
                        return;
                    }
                }
            }
        };

        auto layerId = []( const std::string& aName ) -> PCB_LAYER_ID
        {
            for( PCB_LAYER_ID l : LSET::AllCuMask().Seq() )
            {
                if( u8( LSET::Name( l ) ) == aName )
                    return l;
            }

            return UNDEFINED_LAYER;
        };

        auto isClose = []( const VECTOR2I& a, const VECTOR2I& b ) { return ( a - b ).EuclideanNorm() <= 1000; };

        for( const TCOPPER& k : t.copper )
        {
            auto it = netOfKey.find( k.net );

            if( it == netOfKey.end() || it->second.empty() )
            {
                skippedNet++;
                continue;
            }

            const std::string& net = it->second;

            if( k.type == "via" )
            {
                std::string l1 = mapLayer( aBoard, k.layer, x.mirror, t.copperCount );
                std::string l2 = mapLayer( aBoard, k.layer2, x.mirror, t.copperCount );

                if( k.viaType == "through" )
                {
                    l1 = "F.Cu";
                    l2 = "B.Cu";
                }

                if( l1.empty() || l2.empty() )
                {
                    skippedLayer++;
                    continue;
                }

                PT       at = x( k.a );
                VECTOR2I p( iu( at.x ), iu( at.y ) );
                bool     dup = false;

                for( const PCB_TRACK* o : aBoard->Tracks() )
                    dup = dup || ( o->Type() == PCB_VIA_T && isClose( o->GetPosition(), p ) && u8( o->GetNetname() ) == net );

                if( dup )
                {
                    already++;
                    continue;
                }

                // a via's layers run top to bottom
                PCB_LAYER_ID a = layerId( l1 ), b = layerId( l2 );

                if( a != UNDEFINED_LAYER && b != UNDEFINED_LAYER && IsCopperLayerLowerThan( a, b ) )
                    std::swap( l1, l2 );

                SHAPE_CIRCLE circle( p, iu( k.width ) / 2 );
                conflictAt( circle, layerId( l1 ), net, at );
                vias.push_back( { { "at", ptJson( at ) }, { "size", r4( k.width ) }, { "drill", r4( k.drill ) },
                                  { "net", net }, { "layers", json::array( { l1, l2 } ) }, { "via_type", k.viaType } } );
                continue;
            }

            std::string layer = mapLayer( aBoard, k.layer, x.mirror, t.copperCount );

            if( layer.empty() )
            {
                skippedLayer++;
                continue;
            }

            PT       a = x( k.a ), b = x( k.b );
            VECTOR2I pa( iu( a.x ), iu( a.y ) ), pb( iu( b.x ), iu( b.y ) );
            bool     dup = false;

            for( const PCB_TRACK* o : aBoard->Tracks() )
            {
                dup = dup || ( o->Type() != PCB_VIA_T && u8( LSET::Name( o->GetLayer() ) ) == layer && u8( o->GetNetname() ) == net
                               && ( ( isClose( o->GetStart(), pa ) && isClose( o->GetEnd(), pb ) )
                                    || ( isClose( o->GetStart(), pb ) && isClose( o->GetEnd(), pa ) ) ) );
            }

            if( dup )
            {
                already++;
                continue;
            }

            json j = { { "start", ptJson( a ) }, { "end", ptJson( b ) }, { "width", r4( k.width ) }, { "layer", layer }, { "net", net } };

            if( k.type == "arc" )
                j["mid"] = ptJson( x( k.mid ) );

            SHAPE_SEGMENT seg( pa, pb, iu( k.width ) );
            conflictAt( seg, layerId( layer ), net, a );
            tracks.push_back( j );
        }

        if( skippedNet )
        {
            notes.push_back( std::to_string( skippedNet ) + " piece" + ( skippedNet == 1 ? "" : "s" )
                             + " of copper left out: their net has no counterpart here (a part they ran to is not matched)." );
        }

        if( skippedLayer )
        {
            notes.push_back( std::to_string( skippedLayer ) + " piece" + ( skippedLayer == 1 ? "" : "s" )
                             + " of copper left out: this board has no such copper layer." );
        }

        if( already )
            notes.push_back( std::to_string( already ) + " piece" + ( already == 1 ? " is" : "s are" ) + " already on the board." );

        // tracks here that end on a part that moves are left where they were
        std::set<std::string> movedRefs;

        for( const json& mv : moves )
            movedRefs.insert( mv["ref"].get<std::string>() );

        int stale = 0;

        for( const PCB_TRACK* o : aBoard->Tracks() )
        {
            if( o->Type() == PCB_VIA_T )
                continue;

            bool hit = false;

            for( const FOOTPRINT* fp : aBoard->Footprints() )
            {
                if( hit || !movedRefs.count( u8( fp->GetReference() ) ) )
                    continue;

                for( const PAD* p : fp->Pads() )
                    hit = hit || p->HitTest( o->GetStart() ) || p->HitTest( o->GetEnd() );
            }

            stale += hit ? 1 : 0;
        }

        if( stale && movedCount )
        {
            notes.push_back( std::to_string( stale ) + " track" + ( stale == 1 ? "" : "s" )
                             + " here end on parts that move; they stay where they are (remove or re-route them)." );
        }
    }

    return { { "moves", moves },          { "tracks", tracks },       { "vias", vias },
             { "unmatched", unmatched },  { "left", left },           { "overlaps", overlaps },
             { "conflicts", conflicts },  { "notes", notes },         { "mirrored", x.mirror },
             { "turn", r4( turn * 180.0 / M_PI ) },                  { "fit_mm", r4( fit ) },
             { "matched", (int) refHere.size() }, { "members", (int) t.members.size() },
             { "pairs", refHere } };
}


std::unique_ptr<BOARD> parseBoard( const std::string& aText )
{
    struct UNCAPPED_READER : public STRING_LINE_READER
    {
        UNCAPPED_READER( const std::string& aT ) : STRING_LINE_READER( aT, wxS( "layout source" ) )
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
        throw ANALYSIS_ERROR( "A board could not be read: " + u8( e.What() ) );
    }

    if( !parsed || parsed->Type() != PCB_T )
    {
        delete parsed;
        throw ANALYSIS_ERROR( "A source's text is not a board." );
    }

    return std::unique_ptr<BOARD>( static_cast<BOARD*>( parsed ) );
}

/// The chip's twins on a board (aAnchor's own board or another): the named references, else the same footprint
/// name, else the same value with as many pads.
std::vector<const FOOTPRINT*> twins( const BOARD* aBoard, const FOOTPRINT* aAnchor, const std::vector<std::string>& aRefs )
{
    std::vector<const FOOTPRINT*> out;
    std::string                   name = lower( itemName( aAnchor ) );
    std::string                   value = lower( u8( aAnchor->GetValue() ) );

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( fp == aAnchor )
            continue;

        std::string ref = u8( fp->GetReference() );

        if( !aRefs.empty() )
        {
            if( std::find( aRefs.begin(), aRefs.end(), ref ) != aRefs.end() )
                out.push_back( fp );

            continue;
        }

        if( lower( itemName( fp ) ) == name
            || ( !value.empty() && value != "~" && lower( u8( fp->GetValue() ) ) == value && uniquePads( fp ) == uniquePads( aAnchor ) ) )
        {
            out.push_back( fp );
        }
    }

    return out;
}

} // namespace


json LayoutReuseJson( const BOARD* aBoard, const json& aRequest )
{
    std::string anchorRef = aRequest.value( "anchor", std::string() );

    if( anchorRef.empty() )
        return { { "error", "anchor is the reference of the chip whose layout to reuse (U3)." } };

    const FOOTPRINT* anchor = nullptr;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( u8( fp->GetReference() ) == anchorRef )
            anchor = fp;
    }

    if( !anchor )
        return { { "error", "There is no " + anchorRef + " on the board." } };

    const double radius = std::clamp( aRequest.value( "radius", 6.0 ), 0.5, 50.0 );
    const bool   routing = aRequest.value( "routing", true );
    const size_t maxCands = (size_t) std::clamp( aRequest.value( "max", 12 ), 1, 50 );

    json head = { { "ref", anchorRef }, { "footprint", u8( anchor->GetFPID().Format().wx_str() ) },
                  { "value", u8( anchor->GetValue() ) }, { "side", anchor->IsFlipped() ? "back" : "front" } };
    {
        json parts = json::array();
        auto nets = anchorNets( anchor );

        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            if( wiredToChip( fp, anchor, nets ) )
                parts.push_back( u8( fp->GetReference() ) );
        }

        head["parts"] = parts;
    }

    if( aRequest.contains( "template" ) && !aRequest["template"].is_null() )
    {
        TEMPLATE t = templateOf( aRequest["template"] );
        return { { "anchor", head }, { "plan", planOn( aBoard, anchor, t, routing ) } };
    }

    json candidates = json::array(), skipped = json::array();

    auto consider = [&]( const BOARD* aSource, const FOOTPRINT* aTwin, const std::string& aId, const std::string& aName, bool aSelf )
    {
        TEMPLATE t = readCluster( aSource, aTwin, radius, routing );
        t.sourceId = aId;
        t.sourceName = aName;
        t.self = aSelf;

        if( t.members.empty() && t.copper.empty() )
        {
            skipped.push_back( { { "source", aName }, { "ref", t.anchor.ref }, { "why", "nothing is placed round it" } } );
            return;
        }

        try
        {
            json   plan = planOn( aBoard, anchor, t, routing );
            int    matched = plan["matched"].get<int>();
            int    here = (int) head["parts"].size();
            double score = 100.0 * matched / std::max( { (int) t.members.size(), here, 1 } );
            int    nTracks = 0, nVias = 0;

            for( const TCOPPER& c : t.copper )
                ( c.type == "via" ? nVias : nTracks )++;

            candidates.push_back( { { "source", { { "id", aId }, { "name", aName }, { "self", aSelf } } },
                                    { "ref", t.anchor.ref },
                                    { "footprint", t.anchor.fpid },
                                    { "value", t.anchor.value },
                                    { "score", std::round( score ) },
                                    { "members", (int) t.members.size() },
                                    { "matched", matched },
                                    { "tracks", nTracks },
                                    { "vias", nVias },
                                    { "template", templateJson( t ) },
                                    { "plan", plan } } );
        }
        catch( const ANALYSIS_ERROR& e )
        {
            skipped.push_back( { { "source", aName }, { "ref", t.anchor.ref }, { "why", e.what() } } );
        }
    };

    if( aRequest.value( "self", true ) )
    {
        for( const FOOTPRINT* fp : twins( aBoard, anchor, {} ) )
            consider( aBoard, fp, "", "this board", true );
    }

    for( const json& s : aRequest.value( "sources", json::array() ) )
    {
        if( !s.is_object() || !s.contains( "pcb" ) || !s["pcb"].is_string() )
            continue;

        std::string name = s.value( "name", std::string( "another board" ) );
        std::string id = s.value( "id", std::string() );

        try
        {
            std::unique_ptr<BOARD>   b = parseBoard( s["pcb"].get<std::string>() );
            std::vector<std::string> refs;

            for( const json& r : s.value( "refs", json::array() ) )
            {
                if( r.is_string() )
                    refs.push_back( r.get<std::string>() );
            }

            std::vector<const FOOTPRINT*> list = twins( b.get(), anchor, refs );

            if( list.empty() )
                skipped.push_back( { { "source", name }, { "why", "this chip is not on that board" } } );

            for( const FOOTPRINT* fp : list )
                consider( b.get(), fp, id, name, false );
        }
        catch( const ANALYSIS_ERROR& e )
        {
            skipped.push_back( { { "source", name }, { "why", e.what() } } );
        }
    }

    std::vector<json> list( candidates.begin(), candidates.end() );
    std::stable_sort( list.begin(), list.end(),
                      []( const json& a, const json& b )
                      {
                          if( a["score"] != b["score"] )
                              return a["score"].get<double>() > b["score"].get<double>();

                          if( a["matched"] != b["matched"] )
                              return a["matched"].get<int>() > b["matched"].get<int>();

                          return a["tracks"].get<int>() + a["vias"].get<int>() > b["tracks"].get<int>() + b["vias"].get<int>();
                      } );

    if( list.size() > maxCands )
        list.resize( maxCands );

    return { { "anchor", head }, { "candidates", list }, { "skipped", skipped } };
}

} // namespace ANALYSIS
