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

#include "pin_swap.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <limits>
#include <map>
#include <regex>
#include <set>

#include <board.h>
#include <connectivity/connectivity_algo.h>
#include <connectivity/connectivity_data.h>
#include <footprint.h>
#include <pad.h>
#include <lset.h>
#include <pcb_field.h>
#include <pcb_track.h>

namespace ANALYSIS
{

namespace
{

const char* const SWAP_GROUP_FIELDS[] = { "Swap Groups", "Pin Swap Groups", "Swap_Groups" };


std::string trim( const std::string& s )
{
    size_t a = 0, b = s.size();

    while( a < b && std::isspace( (unsigned char) s[a] ) )
        a++;

    while( b > a && std::isspace( (unsigned char) s[b - 1] ) )
        b--;

    return s.substr( a, b - a );
}


std::string lower( std::string s )
{
    for( char& c : s )
        c = (char) std::tolower( (unsigned char) c );

    return s;
}


/// "1-8" / "A1-A8" / "PA0-PA7" -> pin numbers; anything else is one pin number.
std::vector<std::string> expandRange( const std::string& tok )
{
    static const std::regex re( "^([A-Za-z_]*)(\\d+)\\s*-\\s*([A-Za-z_]*)(\\d+)$" );
    std::smatch             m;

    if( !std::regex_match( tok, m, re ) || ( !m[3].str().empty() && m[3].str() != m[1].str() ) )
    {
        if( tok.empty() )
            return {};

        return { tok };
    }

    double a = std::stod( m[2].str() ), b = std::stod( m[4].str() );

    if( std::abs( b - a ) > 4096 )
        return { tok };

    std::vector<std::string> out;
    long long                ia = (long long) a, ib = (long long) b;
    int                      step = ia <= ib ? 1 : -1;

    for( long long i = ia;; i += step )
    {
        out.push_back( m[1].str() + std::to_string( i ) );

        if( i == ib )
            break;
    }

    return out;
}


std::string refOf( const FOOTPRINT* fp )
{
    return fp->GetReference().ToStdString();
}


struct SLOT
{
    PAD*        pad;
    std::string key, num, net;
    double      x, y;
    bool        free;
};


struct NETNOW
{
    std::string name;   ///< the net it carries now ("" for none)
};


bool usable( const std::string& aNet )
{
    static const std::regex unc( "^unconnected-\\(", std::regex::icase );
    return !aNet.empty() && !std::regex_search( aNet, unc );
}

} // namespace


std::vector<SWAP_GROUP> ParseSwapGroups( const std::string& aText, std::vector<std::string>* aErrors )
{
    std::vector<SWAP_GROUP>            groups;
    std::map<std::string, std::string> seen;
    std::vector<std::string>           parts;
    std::string                        cur;

    for( char c : aText )
    {
        if( c == ';' || c == '\n' )
        {
            parts.push_back( cur );
            cur.clear();
        }
        else
        {
            cur += c;
        }
    }

    parts.push_back( cur );

    std::vector<std::string> kept;

    for( const std::string& p : parts )
    {
        if( !trim( p ).empty() )
            kept.push_back( trim( p ) );
    }

    for( size_t gi = 0; gi < kept.size(); gi++ )
    {
        const std::string& part = kept[gi];
        size_t             c = part.find( ':' );
        std::string        name = c != std::string::npos ? trim( part.substr( 0, c ) ) : "";
        std::string        body = c != std::string::npos ? part.substr( c + 1 ) : part;

        if( name.empty() )
            name = "Group " + std::to_string( gi + 1 );

        std::vector<std::string> pins;
        std::string              tok;

        auto flush = [&]()
        {
            std::string t = trim( tok );
            tok.clear();

            if( t.empty() )
                return;

            for( const std::string& p : expandRange( t ) )
            {
                auto was = seen.find( p );

                if( was != seen.end() )
                {
                    if( was->second != name && aErrors )
                        aErrors->push_back( "Pin " + p + " is in both \"" + was->second + "\" and \"" + name + "\"." );

                    continue;
                }

                seen[p] = name;
                pins.push_back( p );
            }
        };

        for( char ch : body )
        {
            if( ch == ',' || std::isspace( (unsigned char) ch ) )
                flush();
            else
                tok += ch;
        }

        flush();

        if( pins.size() < 2 )
        {
            if( aErrors )
                aErrors->push_back( "Group \"" + name + "\" has fewer than two pins." );
        }
        else
        {
            groups.push_back( { name, pins } );
        }
    }

    return groups;
}


std::string SwapGroupText( const FOOTPRINT* aFootprint )
{
    if( !aFootprint )
        return "";

    for( const char* f : SWAP_GROUP_FIELDS )
    {
        for( const PCB_FIELD* field : aFootprint->GetFields() )
        {
            if( field && lower( field->GetName().ToStdString() ) == lower( f ) )
                return field->GetText().ToStdString();
        }
    }

    return "";
}


std::vector<SWAP_GROUP> SwapGroupsOf( const FOOTPRINT* aFootprint )
{
    std::string text = SwapGroupText( aFootprint );

    if( text.empty() )
        return {};

    std::set<std::string> have;

    for( const PAD* p : aFootprint->Pads() )
        have.insert( p->GetNumber().ToStdString() );

    std::vector<SWAP_GROUP> out;

    for( SWAP_GROUP g : ParseSwapGroups( text ) )
    {
        std::vector<std::string> pins;

        for( const std::string& p : g.pins )
        {
            if( have.count( p ) )
                pins.push_back( p );
        }

        if( pins.size() >= 2 )
            out.push_back( { g.name, pins } );
    }

    return out;
}


std::string SwapGroupRefusal( const std::vector<PAD*>& aPads )
{
    if( aPads.empty() )
        return "";

    const FOOTPRINT* fp = aPads[0]->GetParentFootprint();

    for( const PAD* p : aPads )
    {
        if( !fp || p->GetParentFootprint() != fp )
            return "";
    }

    std::vector<SWAP_GROUP> groups = SwapGroupsOf( fp );

    if( groups.empty() )
        return "";

    std::vector<std::string> nums;

    for( const PAD* p : aPads )
        nums.push_back( p->GetNumber().ToStdString() );

    for( const SWAP_GROUP& g : groups )
    {
        bool all = std::all_of( nums.begin(), nums.end(),
                                [&]( const std::string& n )
                                { return std::find( g.pins.begin(), g.pins.end(), n ) != g.pins.end(); } );

        if( all )
            return "";
    }

    auto where = [&]( const std::string& n ) -> std::string
    {
        for( const SWAP_GROUP& g : groups )
        {
            if( std::find( g.pins.begin(), g.pins.end(), n ) != g.pins.end() )
                return "\"" + g.name + "\"";
        }

        return "no swap group";
    };

    std::string list, why;

    for( size_t i = 0; i < nums.size(); i++ )
    {
        list += ( i ? ", " : "" ) + nums[i];
        why += ( i ? ", " : "" ) + nums[i] + " in " + where( nums[i] );
    }

    return refOf( fp ) + ": pads " + list + " are not in one swap group (" + why
           + "). Edit the footprint's Swap Groups field to allow it.";
}


std::vector<int> Assign( const std::vector<std::vector<double>>& cost )
{
    int n = (int) cost.size();

    if( !n )
        return {};

    const double        INF = std::numeric_limits<double>::infinity();
    std::vector<double> u( n + 1, 0 ), v( n + 1, 0 );
    std::vector<int>    p( n + 1, 0 ), way( n + 1, 0 );

    for( int i = 1; i <= n; i++ )
    {
        p[0] = i;
        int                 j0 = 0;
        std::vector<double> minv( n + 1, INF );
        std::vector<bool>   used( n + 1, false );

        do
        {
            used[j0] = true;
            int    i0 = p[j0], j1 = 0;
            double delta = INF;

            for( int j = 1; j <= n; j++ )
            {
                if( !used[j] )
                {
                    double cur = cost[i0 - 1][j - 1] - u[i0] - v[j];

                    if( cur < minv[j] )
                    {
                        minv[j] = cur;
                        way[j] = j0;
                    }

                    if( minv[j] < delta )
                    {
                        delta = minv[j];
                        j1 = j;
                    }
                }
            }

            for( int j = 0; j <= n; j++ )
            {
                if( used[j] )
                {
                    u[p[j]] += delta;
                    v[j] -= delta;
                }
                else
                {
                    minv[j] -= delta;
                }
            }

            j0 = j1;
        } while( p[j0] != 0 );

        do
        {
            int j1 = way[j0];
            p[j0] = p[j1];
            j0 = j1;
        } while( j0 );
    }

    std::vector<int> out( n, 0 );

    for( int j = 1; j <= n; j++ )
    {
        if( p[j] )
            out[p[j] - 1] = j - 1;
    }

    return out;
}


SWAP_RESULT OptimizeSwaps( const BOARD* aBoard, const SWAP_OPTIONS& o )
{
    SWAP_RESULT res;

    // what is connected to each pad without zones (a routed pad is not free to move)
    std::shared_ptr<CONNECTIVITY_DATA>    conn = aBoard->GetConnectivity();
    std::shared_ptr<CN_CONNECTIVITY_ALGO> algo = conn ? conn->GetConnectivityAlgo() : nullptr;

    auto isFree = [&]( PAD* pad ) -> bool
    {
        if( !algo || !algo->ItemExists( pad ) )
            return true;

        for( CN_ITEM* ci : algo->ItemEntry( pad ).GetItems() )
        {
            for( CN_ITEM* other : ci->ConnectedItems() )
            {
                if( other->Parent() && other->Parent() != pad && other->Parent()->Type() != PCB_ZONE_T )
                    return false;
            }
        }

        return true;
    };

    // pads whose copper touches another pad's (a drain tab over four pins, a USB-C pin pair): the web joins touching
    // copper of one net into one piece, and KiCad's connectivity does not link pad to pad, so look for it here
    std::set<const PAD*> touching;
    {
        std::map<int, std::vector<PAD*>> byNet;

        for( FOOTPRINT* fp : aBoard->Footprints() )
        {
            for( PAD* pad : fp->Pads() )
            {
                if( pad->GetAttribute() != PAD_ATTRIB::NPTH )
                    byNet[pad->GetNetCode()].push_back( pad );
            }
        }

        std::vector<PAD*> netless = byNet.count( 0 ) ? byNet[0] : std::vector<PAD*>();

        auto touch = [&]( PAD* a, PAD* b )
        {
            if( a == b || !a->GetBoundingBox().Intersects( b->GetBoundingBox() ) )
                return;

            LSET shared = ( a->GetLayerSet() & b->GetLayerSet() ) & LSET::AllCuMask();

            for( PCB_LAYER_ID layer : shared.Seq() )
            {
                if( a->GetEffectiveShape( layer )->Collide( b->GetEffectiveShape( layer ).get(), 0 ) )
                {
                    touching.insert( a );
                    touching.insert( b );
                    return;
                }
            }
        };

        for( auto& [code, pads] : byNet )
        {
            for( size_t i = 0; i < pads.size(); i++ )
            {
                for( size_t j = i + 1; j < pads.size(); j++ )
                    touch( pads[i], pads[j] );

                if( code != 0 )
                {
                    for( PAD* n : netless )
                        touch( pads[i], n );
                }
            }
        }
    }

    // where each net can be reached: the pads of every footprint and every track or via end on it
    struct REACH
    {
        const FOOTPRINT* fp;
        double           x, y;
    };

    std::map<std::string, std::vector<REACH>>       reach;
    std::map<const FOOTPRINT*, std::vector<SLOT>> slots;

    auto put = [&]( const std::string& net, const FOOTPRINT* fp, double x, double y )
    {
        if( !net.empty() )
            reach[net].push_back( { fp, x, y } );
    };

    for( FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::vector<SLOT>& list = slots[fp];
        int                index = 0;

        for( PAD* pad : fp->Pads() )
        {
            SLOT s;
            s.pad = pad;
            s.key = fp->m_Uuid.AsStdString() + "#" + std::to_string( index++ );
            s.num = pad->GetNumber().ToStdString();
            s.net = pad->GetNetname().ToStdString();
            s.x = pad->GetPosition().x / 1e6;
            s.y = pad->GetPosition().y / 1e6;
            s.free = pad->GetAttribute() == PAD_ATTRIB::NPTH || ( isFree( pad ) && !touching.count( pad ) );
            list.push_back( s );
            put( s.net, fp, s.x, s.y );
        }
    }

    for( PCB_TRACK* t : aBoard->Tracks() )
    {
        std::string net = t->GetNetname().ToStdString();

        if( t->Type() == PCB_VIA_T )
        {
            put( net, nullptr, t->GetPosition().x / 1e6, t->GetPosition().y / 1e6 );
        }
        else
        {
            put( net, nullptr, t->GetStart().x / 1e6, t->GetStart().y / 1e6 );
            put( net, nullptr, t->GetEnd().x / 1e6, t->GetEnd().y / 1e6 );
        }
    }

    auto dist = [&]( const std::string& net, const FOOTPRINT* fp, double x, double y ) -> double
    {
        auto it = reach.find( net );

        if( it == reach.end() )
            return 0;

        double d = std::numeric_limits<double>::infinity();

        for( const REACH& q : it->second )
        {
            if( q.fp != fp )
                {
                double dx = q.x - x, dy = q.y - y;
                d = std::min( d, std::sqrt( dx * dx + dy * dy ) );   // as the web's (std::hypot rounds differently)
            }
        }

        return std::isfinite( d ) ? d : 0;
    };

    std::vector<FOOTPRINT*> fps;

    if( o.ids.empty() )
    {
        fps.assign( aBoard->Footprints().begin(), aBoard->Footprints().end() );
    }
    else
    {
        for( const std::string& id : o.ids )
        {
            for( FOOTPRINT* fp : aBoard->Footprints() )
            {
                if( fp->m_Uuid.AsStdString() == id )
                    fps.push_back( fp );
            }
        }
    }

    for( FOOTPRINT* fp : fps )
    {
        std::string                               ref = refOf( fp ), id = fp->m_Uuid.AsStdString();
        std::vector<SLOT>&                        sl = slots[fp];
        std::map<std::string, std::vector<SLOT*>> byNum;
        std::map<std::string, std::string>        netNow;

        for( SLOT& s : sl )
        {
            byNum[s.num].push_back( &s );
            netNow[s.key] = s.net;
        }

        auto cost = [&]( const SLOT* s, const std::string& net )
        {
            return dist( net, fp, s->x, s->y );
        };

        // ---- gates
        const auto& units = fp->GetUnitInfo();

        if( o.gates && units.size() >= 2 )
        {
            std::map<size_t, std::vector<int>> bySize;
            std::vector<size_t>                sizeOrder;

            for( size_t i = 0; i < units.size(); i++ )
            {
                size_t n = units[i].m_pins.size();

                if( !bySize.count( n ) )
                    sizeOrder.push_back( n );

                bySize[n].push_back( (int) i );
            }

            for( size_t n : sizeOrder )
            {
                const std::vector<int>& members = bySize[n];

                if( n == 0 || members.size() < 2 )
                    continue;

                std::vector<std::vector<SLOT*>> pads;

                for( int ui : members )
                {
                    std::vector<SLOT*> ps;

                    for( const wxString& pin : units[ui].m_pins )
                    {
                        auto it = byNum.find( pin.ToStdString() );
                        ps.push_back( it == byNum.end() || it->second.empty() ? nullptr : it->second[0] );
                    }

                    pads.push_back( ps );
                }

                std::vector<std::string>        skipped;
                std::vector<std::vector<SLOT*>> pm;

                for( size_t m = 0; m < members.size(); m++ )
                {
                    bool good = std::all_of( pads[m].begin(), pads[m].end(),
                                             []( const SLOT* s ) { return s && s->free; } );

                    if( good )
                    {
                        pm.push_back( pads[m] );
                    }
                    else
                    {
                        std::string nm = units[members[m]].m_unitName.ToStdString();
                        skipped.push_back( nm.empty() ? "unit " + std::to_string( members[m] + 1 ) : nm );
                    }
                }

                if( pm.size() < 2 )
                    continue;

                std::vector<std::vector<std::string>> sig;

                for( const auto& ps : pm )
                {
                    std::vector<std::string> s;

                    for( const SLOT* p : ps )
                        s.push_back( netNow[p->key] );

                    sig.push_back( s );
                }

                if( std::all_of( sig.begin(), sig.end(), [&]( const auto& s ) { return s == sig[0]; } ) )
                    continue;

                std::vector<std::vector<double>> c( pm.size(), std::vector<double>( pm.size(), 0 ) );

                for( size_t i = 0; i < pm.size(); i++ )
                {
                    for( size_t j = 0; j < pm.size(); j++ )
                    {
                        double a = 0;

                        for( size_t k = 0; k < pm[i].size(); k++ )
                            a += cost( pm[i][k], sig[j][k] );

                        c[i][j] = a;
                    }
                }

                double           was = 0, now = 0;
                std::vector<int> pick = Assign( c );

                for( size_t i = 0; i < c.size(); i++ )
                {
                    was += c[i][i];
                    now += c[i][pick[i]];
                }

                if( was - now < o.minGain )
                    continue;

                int count = 0;

                for( size_t i = 0; i < pick.size(); i++ )
                {
                    size_t j = pick[i];

                    if( j == i )
                        continue;

                    for( size_t k = 0; k < pm[i].size(); k++ )
                    {
                        const std::string& to = sig[j][k];

                        if( to == sig[i][k] )
                            continue;

                        netNow[pm[i][k]->key] = to;
                        count++;
                    }
                }

                res.summary.push_back( { ref, id, "gates", std::to_string( n ) + "-pin units", was, now, count,
                                         skipped } );
            }
        }

        // ---- pins in swap groups
        if( o.pins )
        {
            for( const SWAP_GROUP& g : SwapGroupsOf( fp ) )
            {
                std::vector<SLOT*>       members;
                std::vector<std::string> skipped;

                for( const std::string& pin : g.pins )
                {
                    for( SLOT* s : byNum[pin] )
                    {
                        if( !usable( netNow[s->key] ) )
                            continue;

                        if( !s->free )
                        {
                            skipped.push_back( pin );
                            continue;
                        }

                        members.push_back( s );
                    }
                }

                if( members.size() < 2 )
                {
                    if( !skipped.empty() )
                        res.summary.push_back( { ref, id, "pins", g.name, 0, 0, 0, skipped } );

                    continue;
                }

                std::vector<std::string> nets;

                for( SLOT* s : members )
                    nets.push_back( netNow[s->key] );

                std::vector<std::vector<double>> c( members.size(), std::vector<double>( members.size(), 0 ) );

                for( size_t i = 0; i < members.size(); i++ )
                {
                    for( size_t j = 0; j < members.size(); j++ )
                        c[i][j] = cost( members[i], nets[j] );
                }

                double           was = 0, now = 0;
                std::vector<int> pick = Assign( c );

                for( size_t i = 0; i < c.size(); i++ )
                {
                    was += c[i][i];
                    now += c[i][pick[i]];
                }

                int count = 0;

                if( was - now > 1e-6 )
                {
                    for( size_t i = 0; i < pick.size(); i++ )
                    {
                        if( nets[pick[i]] == nets[i] )
                            continue;

                        netNow[members[i]->key] = nets[pick[i]];
                        count++;
                    }
                }

                res.summary.push_back( { ref, id, "pins", g.name, was, count ? now : was, count, skipped } );
            }
        }

        for( const SLOT& s : sl )
        {
            const std::string& to = netNow[s.key];

            if( to == s.net )
                continue;

            res.moves.push_back( { s.pad, s.key, ref, s.num, s.net, to } );
        }
    }

    for( const SWAP_SUMMARY& s : res.summary )
    {
        res.before += s.before;
        res.after += s.after;
    }

    return res;
}


std::vector<SWAP_PROBLEM> SwapGroupProblems( const BOARD* aBoard )
{
    std::vector<SWAP_PROBLEM> out;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::string text = SwapGroupText( fp );

        if( text.empty() )
            continue;

        std::vector<std::string> errors;
        std::vector<SWAP_GROUP>  groups = ParseSwapGroups( text, &errors );
        std::string              ref = refOf( fp ), id = fp->m_Uuid.AsStdString();
        std::set<std::string>    have;

        for( const PAD* p : fp->Pads() )
            have.insert( p->GetNumber().ToStdString() );

        for( const std::string& e : errors )
            out.push_back( { id, ref, ref + " Swap Groups: " + e } );

        for( const SWAP_GROUP& g : groups )
        {
            std::vector<std::string> missing;

            for( const std::string& p : g.pins )
            {
                if( !have.count( p ) )
                    missing.push_back( p );
            }

            if( missing.empty() )
                continue;

            std::string list;

            for( size_t i = 0; i < std::min<size_t>( 8, missing.size() ); i++ )
                list += ( i ? ", " : "" ) + missing[i];

            if( missing.size() > 8 )
                list += ", …";

            out.push_back( { id, ref, ref + " Swap Groups: \"" + g.name + "\" names pads the footprint does not have ("
                                           + list + ")." } );
        }
    }

    return out;
}


nlohmann::json PinSwapJson( const BOARD* aBoard, const nlohmann::json& a )
{
    using json = nlohmann::json;
    SWAP_OPTIONS o;

    if( a.contains( "ids" ) && a["ids"].is_array() )
    {
        for( const json& id : a["ids"] )
        {
            if( id.is_string() )
                o.ids.push_back( id.get<std::string>() );
        }
    }

    o.pins = a.value( "pins", true );
    o.gates = a.value( "gates", true );

    if( a.contains( "minGain" ) && a["minGain"].is_number() )
        o.minGain = a["minGain"].get<double>();

    SWAP_RESULT r = OptimizeSwaps( aBoard, o );
    json        moves = json::array(), summary = json::array(), problems = json::array();

    for( const SWAP_MOVE& m : r.moves )
        moves.push_back( { { "key", m.key }, { "ref", m.ref }, { "pad", m.padNumber }, { "from", m.from }, { "to", m.to } } );

    for( const SWAP_SUMMARY& s : r.summary )
    {
        summary.push_back( { { "ref", s.ref },       { "id", s.id },       { "kind", s.kind },
                             { "group", s.group },   { "before", s.before }, { "after", s.after },
                             { "moves", s.moves },   { "skipped", s.skipped } } );
    }

    for( const SWAP_PROBLEM& p : SwapGroupProblems( aBoard ) )
        problems.push_back( { { "id", p.id }, { "ref", p.ref }, { "message", p.message } } );

    return { { "moves", moves }, { "summary", summary }, { "before", r.before }, { "after", r.after },
             { "problems", problems } };
}

} // namespace ANALYSIS
