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

// The autorouter's options and result as JSON: the shapes of route.ts RouteOptions and RouteResult.  A result's
// items carry plain numbers (the web builds its nodes from them, the desktop its tracks and vias).

#include "ar_router.h"

namespace ANALYSIS
{
namespace AR
{

using OJ = nlohmann::ordered_json;
using J = nlohmann::json;

namespace
{

void flag( const OJ& j, const char* key, bool& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_boolean() )
        out = it->get<bool>();
}

void number( const OJ& j, const char* key, std::optional<double>& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_number() )
        out = it->get<double>();
}

void number( const OJ& j, const char* key, double& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_number() )
        out = it->get<double>();
}

void whole( const OJ& j, const char* key, std::optional<int>& out )
{
    auto it = j.find( key );

    if( it != j.end() && it->is_number() )
        out = (int) it->get<double>();
}

bool strings( const OJ& j, const char* key, std::vector<std::string>& out )
{
    auto it = j.find( key );

    if( it == j.end() || !it->is_array() )
        return false;

    out.clear();

    for( const OJ& v : *it )
    {
        if( v.is_string() )
            out.push_back( v.get<std::string>() );
    }

    return true;
}

bool box( const OJ& j, Box& out )
{
    if( !j.is_array() || j.size() < 4 )
        return false;

    for( int i = 0; i < 4; i++ )
    {
        if( !j[i].is_number() )
            return false;

        out[i] = j[i].get<double>();
    }

    return true;
}

template <typename T>
void put( J& j, const char* key, const std::optional<T>& v )
{
    if( v )
        j[key] = *v;
}

J pt( const Pt& p )
{
    return J::array( { p[0], p[1] } );
}

} // namespace

RouteOptions OptionsFromJson( const OJ& j )
{
    RouteOptions o;

    if( !j.is_object() )
        return o;

    flag( j, "edgeRuns", o.edgeRuns );

    if( auto it = j.find( "fence" ); it != j.end() )
    {
        if( it->is_boolean() )
        {
            o.fenceOff = !it->get<bool>();
        }
        else if( it->is_object() )
        {
            number( *it, "spacing", o.fenceSpacing );
            strings( *it, "nets", o.fenceNets );

            if( auto rv = it->find( "returnVias" ); rv != it->end() && rv->is_boolean() )
                o.fenceReturnVias = rv->get<bool>();
        }
    }

    if( auto it = j.find( "separate" ); it != j.end() )
    {
        if( it->is_boolean() )
        {
            o.separateOff = !it->get<bool>();
        }
        else if( it->is_object() )
        {
            number( *it, "quiet", o.sepQuiet );
            number( *it, "noisy", o.sepNoisy );
            number( *it, "nearPads", o.sepNearPads );
        }
    }

    o.hasNets = strings( j, "nets", o.nets );
    strings( j, "layers", o.layers );
    flag( j, "allowVias", o.allowVias );
    flag( j, "ripUp", o.ripUp );

    if( auto it = j.find( "ripup" ); it != j.end() && it->is_string() )
        o.ripup = it->get<std::string>();

    whole( j, "passes", o.passes );
    number( j, "pitch", o.pitch );

    if( auto it = j.find( "weights" ); it != j.end() && it->is_object() )
    {
        number( *it, "length", o.wLength );
        number( *it, "via", o.wVia );
        number( *it, "bend45", o.wBend45 );
        number( *it, "bend90", o.wBend90 );
        number( *it, "wrongDir", o.wWrongDir );
        number( *it, "viaLevel", o.wViaLevel );
        number( *it, "extraLevels", o.wExtraLevels );
        number( *it, "mitre", o.wMitre );
    }

    number( j, "signalWidth", o.signalWidth );
    number( j, "powerWidth", o.powerWidth );
    flag( j, "impedance", o.impedance );
    flag( j, "splitPairs", o.splitPairs );
    flag( j, "fanoutVias", o.fanoutVias );

    if( auto it = j.find( "plan" ); it != j.end() )
    {
        PlanOptions& q = o.plan;

        if( it->is_boolean() )
        {
            q.on = it->get<bool>();
        }
        else if( it->is_object() )
        {
            q.on = true;
            number( *it, "tile", q.tile );
            number( *it, "iters", q.iters );
            number( *it, "layerCost", q.layerCost );
            number( *it, "outside", q.outside );
            number( *it, "open", q.open );
            number( *it, "ring", q.ring );
            flag( *it, "mask", q.mask );
            flag( *it, "vias", q.vias );
            flag( *it, "strict", q.strict );
            flag( *it, "order", q.order );
            flag( *it, "rip", q.rip );

            if( auto st = it->find( "steer" ); st != it->end() && st->is_string() )
                q.steer = st->get<std::string>();

            if( auto ps = it->find( "paths" ); ps != it->end() && ps->is_object() )
            {
                q.hasPaths = true;

                for( auto net = ps->begin(); net != ps->end(); ++net )
                {
                    std::vector<std::vector<PathPt>> paths;

                    if( net.value().is_array() )
                    {
                        for( const OJ& path : net.value() )
                        {
                            std::vector<PathPt> pts;

                            if( path.is_array() )
                            {
                                for( const OJ& p : path )
                                {
                                    if( !p.is_array() || p.size() < 2 || !p[0].is_number() || !p[1].is_number() )
                                        continue;

                                    PathPt q2;
                                    q2.x = p[0].get<double>();
                                    q2.y = p[1].get<double>();

                                    if( p.size() > 2 && p[2].is_number() )
                                    {
                                        q2.isNum = true;
                                        q2.num = p[2].get<double>();
                                    }
                                    else if( p.size() > 2 && p[2].is_string() )
                                    {
                                        q2.name = p[2].get<std::string>();
                                    }

                                    pts.push_back( q2 );
                                }
                            }

                            paths.push_back( pts );
                        }
                    }

                    q.paths.set( net.key(), paths );
                }
            }
        }
    }

    if( auto it = j.find( "escapes" ); it != j.end() )
    {
        if( it->is_boolean() )
        {
            o.escapesSet = true;
            o.escapesOff = !it->get<bool>();
        }
        else if( it->is_number() )
        {
            o.escapesSet = true;
            o.escapeDepth = it->get<double>();
        }
        else if( it->is_object() )
        {
            o.escapesSet = true;
            number( *it, "depth", o.escapeDepth );
            number( *it, "spread", o.escapeSpread );
            flag( *it, "small", o.escapeSmall );
        }
    }

    o.hasEscapeRows = strings( j, "escapeRows", o.escapeRows );

    if( auto it = j.find( "fanoutLanes" ); it != j.end() )
    {
        if( it->is_boolean() )
            o.fanoutLanesOff = !it->get<bool>();
        else if( it->is_number() )
            o.fanoutLanes = it->get<double>();
    }

    flag( j, "matchLengths", o.matchLengths );

    if( auto it = j.find( "match" ); it != j.end() && it->is_array() )
    {
        for( const OJ& g : *it )
        {
            if( !g.is_object() )
                continue;

            MatchSpec spec;
            strings( g, "nets", spec.nets );
            number( g, "tolerance", spec.tolerance );
            number( g, "length", spec.length );
            o.match.push_back( spec );
        }
    }

    number( j, "skewTolerance", o.skewTolerance );
    number( j, "maxAmplitude", o.maxAmplitude );
    flag( j, "pairs", o.pairs );
    number( j, "pairGap", o.pairGap );
    flag( j, "pairEscape", o.pairEscape );
    number( j, "maxUncoupled", o.maxUncoupled );
    flag( j, "fewerVias", o.fewerVias );
    number( j, "maxViasPerConnection", o.maxViasPerConnection );
    number( j, "antennaBand", o.antennaBand );
    flag( j, "smallVias", o.smallVias );
    flag( j, "bundle", o.bundle );
    flag( j, "planarFirst", o.planarFirst );
    number( j, "timeMs", o.timeMs );
    flag( j, "zones", o.zones );
    flag( j, "joinOwn", o.joinOwn );

    if( auto it = j.find( "groups" ); it != j.end() && it->is_object() )
    {
        for( auto g = it->begin(); g != it->end(); ++g )
        {
            std::vector<std::string> refs;

            if( g.value().is_array() )
            {
                for( const OJ& r : g.value() )
                {
                    if( r.is_string() )
                        refs.push_back( r.get<std::string>() );
                }
            }

            o.groups.set( g.key(), refs );
        }
    }

    flag( j, "groupsFirst", o.groupsFirst );
    flag( j, "criticalFirst", o.criticalFirst );
    flag( j, "splitPlaneEnds", o.splitPlaneEnds );
    flag( j, "planeShortcuts", o.planeShortcuts );
    flag( j, "planeDrops", o.planeDrops );
    number( j, "planeCost", o.planeCost );
    flag( j, "planes", o.planes );
    strings( j, "order", o.order );

    if( auto it = j.find( "netOpts" ); it != j.end() && it->is_object() )
    {
        for( auto n = it->begin(); n != it->end(); ++n )
        {
            const OJ& v = n.value();
            NetPlan   np;

            if( v.is_object() )
            {
                strings( v, "layers", np.layers );
                number( v, "width", np.width );
                number( v, "impedance", np.impedance );
                number( v, "priority", np.priority );
                number( v, "maxVias", np.maxVias );

                if( auto av = v.find( "allowVias" ); av != v.end() && av->is_boolean() )
                    np.allowVias = av->get<bool>();

                if( auto k = v.find( "kind" ); k != v.end() && k->is_string() )
                    np.kind = k->get<std::string>();

                for( const char* key : { "avoid", "viaAvoid" } )
                {
                    if( auto a = v.find( key ); a != v.end() && a->is_array() )
                    {
                        for( const OJ& b : *a )
                        {
                            Box bx{};

                            if( box( b, bx ) )
                                ( std::string( key ) == "avoid" ? np.avoid : np.viaAvoid ).push_back( bx );
                        }
                    }
                }
            }

            o.netOpts.set( n.key(), np );
        }
    }

    if( auto it = j.find( "keepouts" ); it != j.end() && it->is_array() )
    {
        for( const OJ& k : *it )
        {
            KeepoutSpec spec;

            if( !k.is_object() || !k.contains( "box" ) || !box( k["box"], spec.box ) )
                continue;

            strings( k, "layers", spec.layers );
            o.keepouts.push_back( spec );
        }
    }

    flag( j, "explain", o.explain );
    flag( j, "stitch", o.stitch );
    whole( j, "connRips", o.connRips );
    whole( j, "blockerRips", o.blockerRips );

    if( auto it = j.find( "view" ); it != j.end() && it->is_object() )
    {
        o.view.on = true;

        if( auto r = it->find( "ref" ); r != it->end() && r->is_string() )
            o.view.ref = r->get<std::string>();

        if( auto b = it->find( "box" ); b != it->end() )
        {
            Box bx{};

            if( box( *b, bx ) )
                o.view.box = bx;
        }

        if( auto d = it->find( "depths" ); d != it->end() && d->is_array() )
        {
            for( const OJ& v : *d )
            {
                if( v.is_number() )
                    o.view.depths.push_back( v.get<double>() );
            }
        }

        number( *it, "margin", o.view.margin );
    }

    return o;
}

J ResultToJson( const RouteResult& R )
{
    J j = J::object();
    J items = J::array();

    for( const RouteItem& it : R.items )
    {
        if( it.via )
        {
            items.push_back( { { "kind", "via" }, { "x", it.x1 }, { "y", it.y1 }, { "size", it.size }, { "drill", it.drill },
                               { "span", it.span }, { "netName", it.net }, { "conn", it.conn } } );
        }
        else
        {
            items.push_back( { { "kind", "segment" }, { "x1", it.x1 }, { "y1", it.y1 }, { "x2", it.x2 }, { "y2", it.y2 },
                               { "width", it.width }, { "layer", it.layer }, { "netName", it.net }, { "conn", it.conn } } );
        }
    }

    j["items"] = items;
    j["total"] = R.total;
    j["routed"] = R.routed;
    J failed = J::array();

    for( const Failed& f : R.failed )
        failed.push_back( { { "net", f.net }, { "a", pt( f.a ) }, { "b", pt( f.b ) } } );

    j["failed"] = failed;
    j["segments"] = R.segments;
    j["vias"] = R.vias;
    j["length"] = R.length;
    j["ms"] = R.ms;
    j["passes"] = R.passes;
    j["zoneEnds"] = R.zoneEnds;
    j["zoneCovered"] = R.zoneCovered;
    j["grid"] = { { "pitch", R.gridPitch }, { "w", R.gridW }, { "h", R.gridH }, { "layers", R.gridLayers } };
    j["nets"] = R.nets;
    J conns = J::array();

    for( const ConnReport& c : R.connections )
    {
        auto end = []( const ConnEnd& e )
        {
            J o = { { "x", e.x }, { "y", e.y } };

            if( e.pad )
                o["pad"] = *e.pad;

            return o;
        };

        J o = { { "net", c.net }, { "from", end( c.from ) }, { "to", end( c.to ) }, { "routed", c.routed }, { "length", c.length },
                { "vias", c.vias }, { "bends", c.bends }, { "layers", c.layers }, { "detourRatio", c.detourRatio } };
        put( o, "reason", c.reason );
        put( o, "detail", c.detail );

        if( c.hasBlockedBy )
        {
            o["blockedBy"] = { { "nets", c.blockedNets } };

            if( !c.blockedItems.empty() )
                o["blockedBy"]["items"] = c.blockedItems;
        }

        conns.push_back( o );
    }

    j["connections"] = conns;

    if( R.pairs )
    {
        J arr = J::array();

        for( const PairReport& p : *R.pairs )
        {
            J o = { { "p", p.p }, { "n", p.n }, { "coupled", p.coupled } };
            put( o, "layer", p.layer );
            put( o, "width", p.width );
            put( o, "gap", p.gap );
            put( o, "lengthP", p.lengthP );
            put( o, "lengthN", p.lengthN );
            put( o, "skew", p.skew );
            put( o, "reason", p.reason );
            put( o, "uncoupled", p.uncoupled );
            put( o, "vias", p.vias );
            arr.push_back( o );
        }

        j["pairs"] = arr;
    }

    if( R.impedance )
    {
        J arr = J::array();

        for( const ImpedanceReport& z : *R.impedance )
        {
            J o = { { "nets", z.nets }, { "target", z.target }, { "differential", z.differential }, { "layer", z.layer }, { "model", z.model },
                    { "width", z.width ? J( *z.width ) : J() }, { "applied", z.applied } };
            put( o, "gap", z.gap );
            put( o, "achieved", z.achieved );
            put( o, "note", z.note );
            arr.push_back( o );
        }

        j["impedance"] = arr;
    }

    if( R.matched )
    {
        J arr = J::array();

        for( const MatchReport& m : *R.matched )
        {
            J members = J::array();

            for( const MatchMember& mm : m.members )
            {
                J o = { { "nets", mm.nets }, { "before", mm.before }, { "length", mm.length }, { "matched", mm.matched } };
                put( o, "note", mm.note );
                members.push_back( o );
            }

            arr.push_back( { { "group", m.group }, { "target", m.target }, { "tolerance", m.tolerance }, { "members", members } } );
        }

        j["matched"] = arr;
    }

    if( R.domains )
    {
        J kinds = J::object();

        for( auto& [n, k] : R.domains->kinds )
            kinds[n] = k;

        j["domains"] = { { "kinds", kinds }, { "quiet", R.domains->quiet }, { "noisy", R.domains->noisy }, { "relaxed", R.domains->relaxed } };
    }

    if( R.fences )
    {
        J arr = J::array();

        for( const FenceReport& f : *R.fences )
        {
            J o = { { "net", f.net }, { "ground", f.ground }, { "fence", f.fence }, { "returns", f.returns }, { "spacing", f.spacing } };
            put( o, "note", f.note );
            arr.push_back( o );
        }

        j["fences"] = arr;
    }

    if( R.groups )
    {
        J members = J::object();

        for( auto& [g, refs] : R.groups->members )
            members[g] = refs;

        j["groups"] = { { "clusters", R.groups->clusters }, { "inside", R.groups->inside }, { "insideRouted", R.groups->insideRouted },
                        { "insideVias", R.groups->insideVias }, { "critical", R.groups->critical }, { "members", members } };
    }

    if( R.fanout )
    {
        const FanReport& f = *R.fanout;
        J                o = J::object();

        if( !f.noteOnly )
        {
            J boxed = J::array();

            for( const Boxed& b : f.boxed )
                boxed.push_back( { { "pad", b.pad }, { "net", b.net }, { "reason", b.reason }, { "blockedBy", b.blockedBy } } );

            o = { { "escapes", f.escapes }, { "ring", f.ring }, { "via", f.via }, { "used", f.used }, { "boxed", boxed } };
            put( o, "rows", f.rows );
        }

        put( o, "kept", f.kept );

        if( f.open )
            o["open"] = J::array( { ( *f.open )[0], ( *f.open )[1] } );

        j["fanout"] = o;
    }

    if( !R.plan.is_null() )
        j["plan"] = R.plan;

    if( R.ladder )
    {
        const LadderReport& l = *R.ladder;
        j["ladder"] = { { "rescued", l.rescued }, { "mincut", l.mincut }, { "permuted", l.permuted }, { "orders", l.orders },
                        { "feedback", l.feedback },
                        { "rungs", { { "via", l.rungs[0] }, { "half", l.rungs[1] }, { "neck", l.rungs[2] }, { "escape", l.rungs[3] } } },
                        { "tried", l.tried }, { "rolledBack", l.rolledBack } };
    }

    if( !R.view.is_null() )
        j["view"] = R.view;

    return j;
}

namespace
{

J shapeJson( const ShapeP& sp )
{
    if( !sp )
        return nullptr;

    const Shape& s = *sp;
    auto pts = [&]( const std::vector<Pt>& v )
    {
        J a = J::array();

        for( const Pt& q : v )
            a.push_back( { q[0], q[1] } );

        return a;
    };

    switch( s.t )
    {
    case Shape::CIRCLE: return { { "t", "circle" }, { "x", s.x }, { "y", s.y }, { "r", s.r } };
    case Shape::SEG: return { { "t", "seg" }, { "a", { s.a[0], s.a[1] } }, { "b", { s.b[0], s.b[1] } }, { "r", s.r } };
    case Shape::PATH: return { { "t", "path" }, { "pts", pts( s.pts ) }, { "r", s.r } };
    case Shape::RECT:
        return { { "t", "rect" }, { "x", s.x }, { "y", s.y }, { "w", s.w }, { "h", s.h }, { "rot", s.rot }, { "rr", s.rr } };
    case Shape::POLY: return { { "t", "poly" }, { "pts", pts( s.pts ) }, { "solid", s.solid } };
    default: return nullptr;
    }
}

} // namespace


J ModelToJson( const MDoc& D )
{
    J j = J::object();
    j["copper"] = D.copper;
    J lt = J::object();

    for( const auto& [k, v] : D.layerType )
        lt[k] = v;

    j["layerType"] = lt;
    j["outline"] = J::array();

    for( const Pt& p : D.outline )
        j["outline"].push_back( { p[0], p[1] } );

    j["edgeShapes"] = J::array();

    for( const ShapeP& e : D.edgeShapes )
        j["edgeShapes"].push_back( shapeJson( e ) );

    j["copperText"] = J::array();

    for( const MText& t : D.copperText )
        j["copperText"].push_back( { { "layer", t.layer }, { "box", t.box } } );

    j["copperShapes"] = J::array();

    for( const MCopperShape& g : D.copperShapes )
        j["copperShapes"].push_back( { { "layer", g.layer }, { "net", g.net }, { "polys", g.polys } } );

    j["keepouts"] = J::array();

    for( const MKeepoutShape& k : D.keepoutShapes )
    {
        J pts = J::array();

        for( const Pt& p : k.pts )
            pts.push_back( { p[0], p[1] } );

        j["keepouts"].push_back( { { "pts", pts }, { "layers", k.layers } } );
    }

    const MSettings& S = D.settings;
    j["settings"] = { { "clearance", S.clearance }, { "trackWidth", S.trackWidth }, { "viaDiameter", S.viaDiameter },
                      { "viaDrill", S.viaDrill }, { "edgeClearance", S.edgeClearance }, { "holeClearance", S.holeClearance },
                      { "minClearance", S.minClearance }, { "minTrackWidth", S.minTrackWidth },
                      { "minViaDiameter", S.minViaDiameter }, { "minThroughDrill", S.minThroughDrill },
                      { "minViaAnnular", S.minViaAnnular }, { "minResolvedSpokes", S.minResolvedSpokes }, { "minHoleToHole", S.minHoleToHole } };
    J items = J::array();

    for( const MItem& it : D.items )
    {
        if( it.kind == MItem::FOOTPRINT )
        {
            J pads = J::array();

            for( const MPad& p : it.pads )
                pads.push_back( { { "x", p.x }, { "y", p.y }, { "rot", p.rot }, { "w", p.w }, { "h", p.h }, { "net", p.net },
                                  { "number", p.number }, { "type", p.type }, { "shape", p.shape }, { "drill", p.drill },
                                  { "copper", shapeJson( p.copper ) },
                                  { "thermal", { p.zoneConnect, p.thermalAngle, p.thermalGap, p.circle, p.thermalSpokeWidth } } } );

            items.push_back( { { "kind", "footprint" }, { "ref", it.ref }, { "pads", pads } } );
        }
        else if( it.kind == MItem::ZONE )
        {
            const MZone& z = it.zone;
            items.push_back( { { "kind", "zone" }, { "net", z.net }, { "layers", z.layers }, { "keepout", z.keepout },
                               { "polys", z.polygons.size() }, { "noTracks", z.noTracks }, { "noVias", z.noVias },
                               { "noPour", z.noPour }, { "clr", z.connectClearance }, { "minW", z.minThickness }, { "teardrop", z.teardrop },
                               { "thermal", { z.thermalGap, z.padConnection, z.thermalSpokeWidth } } } );
        }
        else
        {
            items.push_back( { { "kind", it.kind == MItem::VIA ? "via" : it.kind == MItem::ARC ? "arc" : "segment" } } );
        }
    }

    j["items"] = items;
    const MNetlist& nl = D.netlist;
    std::unordered_map<const MCond*, int> condIx;
    J conds = J::array();

    for( size_t i = 0; i < nl.conductors.size(); i++ )
    {
        const MCond& c = nl.conductors[i];
        condIx[&c] = (int) i;
        static const char* kinds[] = { "pad", "segment", "arc", "via", "zone" };
        J anchors = J::array();

        for( const Pt& p : c.anchors )
            anchors.push_back( { p[0], p[1] } );

        conds.push_back( { { "kind", kinds[c.kind] }, { "net", c.net }, { "layers", c.layers }, { "shape", shapeJson( c.shape ) },
                           { "anchors", anchors }, { "bbox", { c.bbox[0], c.bbox[1], c.bbox[2], c.bbox[3] } } } );
    }

    j["conductors"] = conds;
    J nets = J::array();

    for( const auto& [key, n] : nl.nets )
    {
        J cls = J::array();

        for( const MCluster* cl : n.clusters )
        {
            J ix = J::array();

            for( const MCond* c : cl->items )
                ix.push_back( condIx[c] );

            cls.push_back( ix );
        }

        const MNetclass nc = S.netclassOf( key );
        nets.push_back( { { "key", key }, { "clusters", cls },
                          { "class", { { "clearance", nc.clearance }, { "track_width", nc.track_width },
                                       { "via_diameter", nc.via_diameter }, { "via_drill", nc.via_drill },
                                       { "isDefault", nc.isDefault } } } } );
    }

    j["nets"] = nets;
    J st = J::array();

    for( const auto& l : D.stackup.layers )
        st.push_back( { { "name", l.name }, { "copper", l.copper }, { "thickness", l.thickness }, { "er", l.er } } );

    j["stackup"] = st;
    return j;
}


J AutorouteJson( const BOARD* aBoard, const J& aRequest )
{
    std::unique_ptr<MDoc> doc = ReadModel( aBoard );

    if( aRequest.value( "dump", std::string() ) == "model" )
        return ModelToJson( *doc );

    const OJ    opts = OJ::parse( aRequest.contains( "options" ) ? aRequest["options"].dump() : std::string( "{}" ) );
    RouteResult r = Route( *doc, OptionsFromJson( opts ) );
    return ResultToJson( r );
}

} // namespace AR
} // namespace ANALYSIS
