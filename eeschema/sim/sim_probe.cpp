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

#include <sim/sim_probe.h>

#include <netlist_exporter_spice.h>
#include <sch_connection.h>
#include <sch_label.h>
#include <sch_line.h>
#include <sch_pin.h>
#include <sch_screen.h>
#include <sch_sheet.h>
#include <sch_sheet_path.h>
#include <sch_sheet_pin.h>
#include <sch_symbol.h>

#include <algorithm>
#include <cmath>
#include <numeric>


namespace
{

using P = std::pair<int, int>;


P key( const VECTOR2I& v )
{
    return { v.x, v.y };
}


/// Whether p lies strictly inside the segment a-b.
bool inside( const VECTOR2I& a, const VECTOR2I& b, const VECTOR2I& p )
{
    if( p == a || p == b )
        return false;

    const int64_t dx = (int64_t) b.x - a.x, dy = (int64_t) b.y - a.y;
    const int64_t px = (int64_t) p.x - a.x, py = (int64_t) p.y - a.y;

    if( dx * py - dy * px != 0 )
        return false;

    const int64_t dot = dx * px + dy * py;
    return dot > 0 && dot < dx * dx + dy * dy;
}


struct EDGE
{
    int    a, b;
    double g;
    size_t piece;
};


int findRoot( std::vector<int>& aParent, int i )
{
    while( aParent[i] != i )
    {
        aParent[i] = aParent[aParent[i]];
        i = aParent[i];
    }

    return i;
}

} // namespace


std::vector<SIM_WIRE_CURRENT> SIM_PROBE::Solve( const std::vector<SIM_WIRE_SEGMENT>&   aWires,
                                                const std::vector<SIM_WIRE_INJECTION>& aInjections,
                                                const std::vector<VECTOR2I>& aBoundaries, double* aResidual,
                                                double* aIntoBoundaries )
{
    std::vector<SIM_WIRE_CURRENT> out;

    if( aResidual )
        *aResidual = 0;

    if( aIntoBoundaries )
        *aIntoBoundaries = 0;

    // ---- every point something connects at, and the segments split where one lies on their middle
    std::vector<VECTOR2I> points;

    for( const SIM_WIRE_SEGMENT& w : aWires )
    {
        points.push_back( w.start );
        points.push_back( w.end );
    }

    for( const SIM_WIRE_INJECTION& i : aInjections )
        points.push_back( i.at );

    for( const VECTOR2I& b : aBoundaries )
        points.push_back( b );

    std::sort( points.begin(), points.end(),
               []( const VECTOR2I& l, const VECTOR2I& r )
               {
                   return key( l ) < key( r );
               } );
    points.erase( std::unique( points.begin(), points.end() ), points.end() );

    for( const SIM_WIRE_SEGMENT& w : aWires )
    {
        std::vector<VECTOR2I> cuts = { w.start };

        for( const VECTOR2I& p : points )
        {
            if( inside( w.start, w.end, p ) )
                cuts.push_back( p );
        }

        cuts.push_back( w.end );
        auto dist = [&]( const VECTOR2I& p )
        {
            return std::hypot( (double) p.x - w.start.x, (double) p.y - w.start.y );
        };
        std::sort( cuts.begin() + 1, cuts.end() - 1,
                   [&]( const VECTOR2I& l, const VECTOR2I& r )
                   {
                       return dist( l ) < dist( r );
                   } );

        for( size_t i = 0; i + 1 < cuts.size(); ++i )
        {
            SIM_WIRE_CURRENT c;
            c.wire = w.wire;
            c.start = cuts[i];
            c.end = cuts[i + 1];
            out.push_back( c );
        }
    }

    // ---- the graph: the boundaries are one node (0), every other point its own
    std::map<P, int> node;
    int              count = 0;
    const bool       hub = !aBoundaries.empty();

    if( hub )
    {
        for( const VECTOR2I& b : aBoundaries )
            node[key( b )] = 0;

        count = 1;
    }

    auto nodeOf = [&]( const VECTOR2I& p )
    {
        auto it = node.find( key( p ) );

        if( it != node.end() )
            return it->second;

        node[key( p )] = count;
        return count++;
    };

    std::vector<EDGE> edges;

    for( size_t i = 0; i < out.size(); ++i )
    {
        double len = std::hypot( (double) out[i].end.x - out[i].start.x, (double) out[i].end.y - out[i].start.y );
        int    a = nodeOf( out[i].start ), b = nodeOf( out[i].end );

        if( len <= 0 || a == b )
            continue;

        edges.push_back( { a, b, 1.0 / len, i } );
    }

    std::vector<double> inj( count, 0.0 );
    std::vector<bool>   onWire( count, false );

    for( const EDGE& e : edges )
        onWire[e.a] = onWire[e.b] = true;

    for( const SIM_WIRE_INJECTION& i : aInjections )
    {
        auto it = node.find( key( i.at ) );

        if( it != node.end() && onWire[it->second] && std::isfinite( i.current ) )
            inj[it->second] += i.current;
    }

    // ---- islands: each is held at 0 V at the boundary node, or at its first node when it has none
    std::vector<int> parent( count );
    std::iota( parent.begin(), parent.end(), 0 );

    for( const EDGE& e : edges )
        parent[findRoot( parent, e.a )] = findRoot( parent, e.b );

    std::vector<bool>     fixed( count, false );
    std::map<int, int>    grounded; // island root -> its fixed node
    std::map<int, double> balance;

    for( int i = 0; i < count; ++i )
        balance[findRoot( parent, i )] += inj[i];

    if( hub )
    {
        fixed[0] = true;
        grounded[findRoot( parent, 0 )] = 0;
    }

    for( int i = 0; i < count; ++i )
    {
        int r = findRoot( parent, i );

        if( !grounded.count( r ) )
        {
            grounded[r] = i;
            fixed[i] = true;
        }
    }

    for( const auto& [root, sum] : balance )
    {
        bool withHub = hub && findRoot( parent, 0 ) == root;

        if( withHub && aIntoBoundaries )
            *aIntoBoundaries += sum;
        else if( !withHub && aResidual )
            *aResidual += std::fabs( sum );
    }

    // ---- the reduced Laplacian: conjugate gradients with a Jacobi preconditioner
    std::vector<int> index( count, -1 );
    int              n = 0;

    for( int i = 0; i < count; ++i )
    {
        if( !fixed[i] )
            index[i] = n++;
    }

    std::vector<double>                              diag( n, 0.0 ), rhs( n, 0.0 ), phi( n, 0.0 );
    std::vector<std::vector<std::pair<int, double>>> off( n );

    for( const EDGE& e : edges )
    {
        int ia = index[e.a], ib = index[e.b];

        if( ia >= 0 )
            diag[ia] += e.g;

        if( ib >= 0 )
            diag[ib] += e.g;

        if( ia >= 0 && ib >= 0 )
        {
            off[ia].push_back( { ib, e.g } );
            off[ib].push_back( { ia, e.g } );
        }
    }

    for( int i = 0; i < count; ++i )
    {
        if( index[i] >= 0 )
            rhs[index[i]] = inj[i];
    }

    auto mul = [&]( const std::vector<double>& x, std::vector<double>& y )
    {
        for( int i = 0; i < n; ++i )
        {
            double s = diag[i] * x[i];

            for( const auto& [j, g] : off[i] )
                s -= g * x[j];

            y[i] = s;
        }
    };

    if( n > 0 )
    {
        std::vector<double> r = rhs, z( n ), p( n ), q( n );
        double              norm = 0;

        for( double v : rhs )
            norm += v * v;

        for( int i = 0; i < n; ++i )
            z[i] = r[i] / diag[i];

        p = z;
        double rz = 0;

        for( int i = 0; i < n; ++i )
            rz += r[i] * z[i];

        for( int it = 0; it < 20 * n + 100 && norm > 0; ++it )
        {
            mul( p, q );
            double pq = 0;

            for( int i = 0; i < n; ++i )
                pq += p[i] * q[i];

            if( pq == 0 )
                break;

            double alpha = rz / pq, rr = 0;

            for( int i = 0; i < n; ++i )
            {
                phi[i] += alpha * p[i];
                r[i] -= alpha * q[i];
                rr += r[i] * r[i];
            }

            if( rr <= 1e-28 * norm )
                break;

            for( int i = 0; i < n; ++i )
                z[i] = r[i] / diag[i];

            double rz2 = 0;

            for( int i = 0; i < n; ++i )
                rz2 += r[i] * z[i];

            for( int i = 0; i < n; ++i )
                p[i] = z[i] + ( rz2 / rz ) * p[i];

            rz = rz2;
        }
    }

    auto potential = [&]( int aNode )
    {
        return index[aNode] >= 0 ? phi[index[aNode]] : 0.0;
    };

    for( const EDGE& e : edges )
    {
        double i = e.g * ( potential( e.a ) - potential( e.b ) );
        double scale = 0;

        for( double v : inj )
            scale = std::max( scale, std::fabs( v ) );

        if( std::fabs( i ) <= 1e-12 * scale )
            i = 0;

        out[e.piece].current = std::fabs( i );
        out[e.piece].dir = i < 0 ? -1 : 1;
    }

    return out;
}


bool SIM_PROBE::NetIs( const wxString& aConnectionName, const wxString& aNet )
{
    if( aConnectionName == aNet )
        return true;

    wxString spice = aConnectionName;
    NETLIST_EXPORTER_SPICE::ConvertToSpiceMarkup( &spice );

    return spice == aNet || spice.CmpNoCase( aNet ) == 0;
}


std::vector<SIM_WIRE_CURRENT> SIM_PROBE::WireCurrents( const SCH_SHEET_PATH& aSheet, const wxString& aNet,
                                                       const std::map<wxString, double>& aPinCurrents,
                                                       SIM_PROBE_REPORT*                 aReport )
{
    std::vector<SIM_WIRE_SEGMENT>   wires;
    std::vector<SIM_WIRE_INJECTION> injections;
    std::vector<VECTOR2I>           boundaries;
    SIM_PROBE_REPORT                report;
    SCH_SCREEN*                     screen = aSheet.LastScreen();

    if( !screen )
        return {};

    auto onNet = [&]( const SCH_ITEM* aItem )
    {
        // GetConnectionName reads either connectivity engine; Connection() is legacy-only
        std::optional<wxString> c = aItem->GetConnectionName( &aSheet );
        return c && NetIs( *c, aNet );
    };

    for( SCH_ITEM* item : screen->Items() )
    {
        switch( item->Type() )
        {
        case SCH_LINE_T:
        {
            SCH_LINE* line = static_cast<SCH_LINE*>( item );

            if( line->IsWire() && onNet( line ) )
                wires.push_back( { line->m_Uuid, line->GetStartPoint(), line->GetEndPoint() } );

            break;
        }

        case SCH_LABEL_T:
        case SCH_GLOBAL_LABEL_T:
        case SCH_HIER_LABEL_T:
            if( onNet( item ) )
            {
                boundaries.push_back( item->GetPosition() );
                report.boundaries++;
            }

            break;

        case SCH_SHEET_T:
            for( SCH_SHEET_PIN* pin : static_cast<SCH_SHEET*>( item )->GetPins() )
            {
                if( onNet( pin ) )
                {
                    boundaries.push_back( pin->GetPosition() );
                    report.boundaries++;
                }
            }

            break;

        case SCH_SYMBOL_T:
        {
            SCH_SYMBOL* symbol = static_cast<SCH_SYMBOL*>( item );
            wxString    ref = symbol->GetRef( &aSheet );

            for( SCH_PIN* pin : symbol->GetPins( &aSheet ) )
            {
                if( !onNet( pin ) )
                    continue;

                if( symbol->IsPower() )
                {
                    boundaries.push_back( pin->GetPosition() );
                    report.boundaries++;
                    continue;
                }

                wxString k = ref + wxS( ":" ) + pin->GetNumber();
                auto     it = aPinCurrents.find( k );

                if( it == aPinCurrents.end() )
                {
                    // where the current is not known, the pin takes what the others leave, like a label
                    report.unknownPins.push_back( k );
                    boundaries.push_back( pin->GetPosition() );
                    continue;
                }

                // ngspice's terminal current flows into the part: the wire gives it up at the pin
                injections.push_back( { pin->GetPosition(), -it->second } );
            }

            break;
        }

        default: break;
        }
    }

    std::vector<SIM_WIRE_CURRENT> out = Solve( wires, injections, boundaries, &report.residual, &report.offSheet );

    for( SIM_WIRE_CURRENT& c : out )
        c.net = aNet;

    if( aReport )
        *aReport = report;

    return out;
}


std::map<wxString, double> SIM_PROBE::PinCurrents( const NETLIST_EXPORTER_SPICE&        aExporter,
                                                   const std::map<std::string, double>& aVectors )
{
    // the vectors by lower case name, "I(x)" read as "x#branch"
    std::map<std::string, double> vec;

    for( const auto& [name, value] : aVectors )
    {
        std::string k = name;
        std::transform( k.begin(), k.end(), k.begin(),
                        []( unsigned char c )
                        {
                            return (char) std::tolower( c );
                        } );

        if( k.size() > 3 && k.rfind( "i(", 0 ) == 0 && k.back() == ')' )
            k = k.substr( 2, k.size() - 3 ) + "#branch";

        vec[k] = value;
    }

    auto find = [&]( const std::vector<std::string>& aNames, double& aValue )
    {
        for( const std::string& n : aNames )
        {
            auto it = vec.find( n );

            if( it != vec.end() )
            {
                aValue = it->second;
                return true;
            }
        }

        return false;
    };

    auto lower = []( std::string s )
    {
        std::transform( s.begin(), s.end(), s.begin(),
                        []( unsigned char c )
                        {
                            return (char) std::tolower( c );
                        } );
        return s;
    };

    std::map<wxString, double> out;

    for( const SPICE_ITEM& item : aExporter.GetItems() )
    {
        if( !item.model || !item.model->IsEnabled() )
            continue;

        const std::string name = lower( item.model->SpiceGenerator().ItemName( item ) );
        const wxString    ref = wxString::FromUTF8( item.refName );
        double            v = 0;

        if( const SIM_ESTIMATE* est = aExporter.FindEstimate( ref ); est && est->simulated )
        {
            for( const auto& [pin, sense] : est->senses )
            {
                if( find( { "v." + name + "." + sense + "#branch" }, v ) )
                    out[ref + wxS( ":" ) + wxString::FromUTF8( pin )] = v;
            }

            continue;
        }

        const int pins = item.model->GetPinCount();

        if( pins == 2 )
        {
            if( find( { name + "#branch", "@" + name + "[i]" }, v ) )
            {
                for( int i = 0; i < 2; ++i )
                {
                    const wxString& sym = item.model->GetPin( i ).symbolPinNumber;

                    if( !sym.IsEmpty() )
                        out[ref + wxS( ":" ) + sym] = i == 0 ? v : -v;
                }
            }

            continue;
        }

        for( int i = 0; i < pins; ++i )
        {
            const SIM_MODEL_PIN& pin = item.model->GetPin( i );

            if( pin.symbolPinNumber.IsEmpty() )
                continue;

            const std::string mp = lower( pin.modelPinName );

            if( find( { name + ":" + mp + "#branch", name + ":" + std::to_string( i + 1 ) + "#branch" }, v ) )
                out[ref + wxS( ":" ) + pin.symbolPinNumber] = v;
        }
    }

    return out;
}
