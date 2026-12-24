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

#include "bus_tune.h"
#include "board_physics.h"   // ANALYSIS_ERROR

#include <algorithm>
#include <cmath>
#include <functional>
#include <limits>
#include <map>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <drc/drc_engine.h>
#include <generators/pcb_tuning_pattern.h>
#include <length_delay_calculation/length_delay_calculation.h>
#include <netclass.h>
#include <netinfo.h>
#include <pcb_track.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr_parser.h>
#include <project.h>
#include <richio.h>
#include <router/pns_headless_session.h>
#include <tool/tool_manager.h>
#include <zone.h>
#include <wildcards_and_files_ext.h>
#include <wx/filename.h>

using json = nlohmann::json;

namespace ANALYSIS
{
namespace
{

constexpr double    TUNE_IU = 1e6;                  // nm per mm
constexpr long long UNCONSTRAINED = 1000000LL * 1000000LL;   // LENGTH_UNCONSTRAINED (1 km in nm)

struct RUN
{
    PCB_TRACK* item = nullptr;
    double     len = 0, ax = 0, ay = 0, bx = 0, by = 0;   // mm
};

struct GOAL
{
    double min = 0, opt = 0, max = 0;   // mm
};

struct TRY
{
    double gain = 0;
    bool   tuned = false, committed = false;
};

enum class MODE
{
    SINGLE,
    DIFFPAIR,
    SKEW
};

const char* modeName( MODE m )
{
    return m == MODE::SKEW ? "skew" : m == MODE::DIFFPAIR ? "diffpair" : "single";
}


/// Fold a list of whole-item wire changes so each item appears once, in the order it first appeared (an item added
/// and then changed is one ADDED with its last text; added and removed again is nothing).
json foldChanges( const json& aChanges )
{
    std::vector<json>          out;
    std::map<std::string, int> at;

    for( const json& c : aChanges )
    {
        std::string id = c.value( "id", std::string() );
        auto        it = at.find( id );

        if( id.empty() || it == at.end() )
        {
            if( !id.empty() )
                at[id] = (int) out.size();

            out.push_back( c );
            continue;
        }

        json&       was = out[it->second];
        std::string k0 = was.value( "kind", std::string() ), k1 = c.value( "kind", std::string() );

        if( k1 == "REMOVED" )
        {
            if( k0 == "ADDED" )
                was = json();   // never existed for the receiver
            else
                was = c;
        }
        else if( k0 == "ADDED" )
        {
            json n = c;
            n["kind"] = "ADDED";
            was = n;
        }
        else if( k0 == "REMOVED" )
        {
            json n = c;
            n["kind"] = "MODIFIED";   // whole-item upsert revives it
            was = n;
        }
        else
        {
            was = c;
        }
    }

    json res = json::array();

    for( json& c : out )
        if( !c.is_null() )
            res.push_back( std::move( c ) );

    return res;
}


class TUNER
{
public:
    TUNER( BOARD* aBoard, TOOL_MANAGER* aToolMgr, const TUNE_OPTIONS& aOpts, json& aChanges ) :
            m_board( aBoard ), m_session( aBoard, aToolMgr ), m_opts( aOpts ), m_changes( aChanges )
    {
    }

    /// The net's tracks outside tuning patterns, longest first (runsOf).
    std::vector<RUN> runsOf( const std::string& aNet ) const
    {
        std::vector<RUN> out;

        for( PCB_TRACK* t : m_board->Tracks() )
        {
            if( t->Type() != PCB_TRACE_T )
                continue;

            if( std::string( t->GetNetname().ToUTF8() ) != aNet )
                continue;

            RUN r;
            r.item = t;
            r.ax = t->GetStart().x / TUNE_IU;
            r.ay = t->GetStart().y / TUNE_IU;
            r.bx = t->GetEnd().x / TUNE_IU;
            r.by = t->GetEnd().y / TUNE_IU;
            r.len = std::hypot( r.bx - r.ax, r.by - r.ay );

            if( r.len < 0.5 )
                continue;

            if( dynamic_cast<PCB_TUNING_PATTERN*>( t->GetParentGroup() ) )
                continue;

            out.push_back( r );
        }

        std::stable_sort( out.begin(), out.end(), []( const RUN& a, const RUN& b ) { return a.len > b.len; } );
        return out;
    }

    /// A delay (ps) as a length (mm) on the net's longest run, through its tuning profile; aFallback when the
    /// profile cannot say (lengthForDelay / canCalculateLengthForDelay).
    double lengthForDelay( double aPs, const std::string& aNet, bool aCoupled, double aFallback ) const
    {
        std::vector<RUN> runs = runsOf( aNet );
        PCB_LAYER_ID     layer = runs.empty() ? F_Cu : runs.front().item->GetLayer();
        int64_t          width = runs.empty() ? 200000 : runs.front().item->GetWidth();
        NETINFO_ITEM*    ni = m_board->FindNet( wxString::FromUTF8( aNet ) );
        const NETCLASS*  nc = ni ? ni->GetNetClass() : nullptr;

        LENGTH_DELAY_CALCULATION*       calc = m_board->GetLengthCalculation();
        TUNING_PROFILE_GEOMETRY_CONTEXT ctx{ nc, layer, width, aCoupled, 0 };

        if( !calc || !nc || !calc->CanCalculateLengthForDelay( ctx ) )
            return aFallback;

        return (double) calc->CalculateLengthForDelay( (int64_t) std::llround( aPs * pcbIUScale.IU_PER_PS ), ctx )
               / TUNE_IU;
    }

    /**
     * One pattern on a run (tryRun): the tuner started on the run at d0, its end at d1 on `side`, aiming at goal(L)
     * where L is the line's length as the placer measures it.  nullopt when the tuner could not start there.
     */
    std::optional<TRY> tryRun( MODE aMode, const RUN& aRun, int aSide, const std::function<GOAL( double )>& aGoal,
                               bool aCommit, double aSpan0 = 0, double aSpan1 = 1 )
    {
        double ux = ( aRun.bx - aRun.ax ) / aRun.len, uy = ( aRun.by - aRun.ay ) / aRun.len;
        double nx = -uy * aSide, ny = ux * aSide;
        double inset = std::min( 1.0, aRun.len * 0.08 );
        double d0 = aRun.len * aSpan0 + inset, d1 = aRun.len * aSpan1 - inset;

        if( d1 - d0 < 1 )
            return std::nullopt;

        double Ax = aRun.ax + ux * d0, Ay = aRun.ay + uy * d0;
        double Bx = aRun.ax + ux * d1, By = aRun.ay + uy * d1;

        BOARD_DESIGN_SETTINGS& bds = m_board->GetDesignSettings();
        LENGTH_TUNING_MODE     ltm = aMode == MODE::SKEW       ? LENGTH_TUNING_MODE::DIFF_PAIR_SKEW
                                     : aMode == MODE::DIFFPAIR ? LENGTH_TUNING_MODE::DIFF_PAIR
                                                               : LENGTH_TUNING_MODE::SINGLE;
        double maxAmp = m_opts.maxAmplitude > 0 ? m_opts.maxAmplitude
                                                : PCB_TUNING_PATTERN::DefaultSettings( bds, ltm ).m_maxAmplitude
                                                          / TUNE_IU;

        json meander = { { "overrideCustomRules", true },
                         { "isTimeDomain", false },
                         { "singleSided", false },
                         { "targetSignalLength", { { "min", 0 }, { "opt", UNCONSTRAINED }, { "max", UNCONSTRAINED } } } };

        if( m_opts.maxAmplitude > 0 )
            meander["maxAmplitude"] = (int) std::llround( m_opts.maxAmplitude * TUNE_IU );

        if( m_opts.minAmplitude > 0 )
            meander["minAmplitude"] = (int) std::llround( m_opts.minAmplitude * TUNE_IU );

        if( m_opts.spacing > 0 )
            meander["spacing"] = (int) std::llround( m_opts.spacing * TUNE_IU );

        // First a target the line can only be too long for: the placer then reports the line as it is (L)
        json measure = meander;

        if( aMode == MODE::SKEW )
            measure["targetSkew"] = { { "min", -1000000000 }, { "opt", -1000000000 }, { "max", -999999999 } };
        else
            measure["targetLength"] = { { "min", 0 }, { "opt", 0 }, { "max", 1 } };

        auto nm = []( double v ) { return (long long) std::llround( v * TUNE_IU ); };
        json cmd = { { "op", "tune" }, { "mode", modeName( aMode ) } };

        auto run = [&]( const std::string& aStep, json aExtra ) -> json
        {
            json c = cmd;
            c["step"] = aStep;

            for( auto& [k, v] : aExtra.items() )
                c[k] = v;

            return m_session.Run( c );
        };

        json started = run( "start", { { "id", aRun.item->m_Uuid.AsStdString() },
                                       { "x", (int) nm( Ax ) }, { "y", (int) nm( Ay ) },
                                       { "meander", measure } } );

        if( !started.value( "ok", false ) || started.value( "state", std::string() ) != "tune" )
        {
            run( "cancel", json::object() );
            return std::nullopt;
        }

        double cx = Bx + nx * maxAmp, cy = By + ny * maxAmp;
        json   moved = run( "move", { { "x", (int) nm( cx ) }, { "y", (int) nm( cy ) } } );

        if( !moved.contains( "length" ) )
        {
            run( "cancel", json::object() );
            return std::nullopt;
        }

        double before = moved["length"].get<double>() / TUNE_IU;
        GOAL   g = aGoal( before );

        if( aMode == MODE::SKEW )
            meander["targetSkew"] = { { "min", (int) nm( g.min ) }, { "opt", (int) nm( g.opt ) }, { "max", (int) nm( g.max ) } };
        else
            meander["targetLength"] = { { "min", nm( g.min ) }, { "opt", nm( g.opt ) }, { "max", nm( g.max ) } };

        json res = run( "settings", { { "meander", meander } } );

        if( !res.value( "hasMeanders", false ) )
        {
            run( "cancel", json::object() );
            return TRY{ 0, false, false };
        }

        TRY out;
        out.gain = res.value( "length", 0.0 ) / TUNE_IU - before;
        out.tuned = res.value( "status", std::string() ) == "tuned";

        if( aCommit )
        {
            json fixed = run( "fix", json::object() );

            if( fixed.contains( "changes" ) )
            {
                for( const json& c : fixed["changes"] )
                    m_changes.push_back( c );
            }

            out.committed = fixed.value( "ok", false );
        }
        else
        {
            run( "cancel", json::object() );
        }

        return out;
    }

    /// Lengthen a net (single track or pair) by aAdd mm, within [aAdd - aLo, aAdd + aHi] (lengthen).
    std::pair<double, int> lengthen( MODE aMode, const std::string& aNet, double aAdd, double aLo, double aHi,
                                     double aSpan0 = 0, double aSpan1 = 1 )
    {
        double left = aAdd;
        int    patterns = 0;

        for( int round = 0; round < 6 && left > aLo * 0.5 && left > 0.01; round++ )
        {
            std::vector<RUN> runs = runsOf( aNet );

            if( runs.size() > 8 )
                runs.resize( 8 );

            if( runs.empty() )
                break;

            struct BEST
            {
                RUN    run;
                int    side;
                double gain;
                bool   tuned;
            };

            std::optional<BEST> best;
            double              want = left;
            auto                goal = [&]( double L ) { return GOAL{ L + want - aLo, L + want, L + want + aHi }; };

            for( const RUN& run : runs )
            {
                for( int side : { 1, -1 } )
                {
                    std::optional<TRY> r = tryRun( aMode, run, side, goal, false, aSpan0, aSpan1 );

                    if( !r || r->gain <= 0.001 )
                        continue;

                    if( !best || ( r->tuned && !best->tuned ) || ( r->tuned == best->tuned && r->gain > best->gain ) )
                        best = BEST{ run, side, r->gain, r->tuned };

                    if( r->tuned )
                        break;
                }

                if( best && best->tuned )
                    break;
            }

            if( !best )
                break;

            std::optional<TRY> r = tryRun( aMode, best->run, best->side, goal, true, aSpan0, aSpan1 );

            if( !r || !r->committed )
                break;

            patterns++;
            left -= r->gain;

            if( r->tuned )
                break;
        }

        return { aAdd - left, patterns };
    }

    /// Phase tune a pair: its shorter line meandered to the longer within ±aTol mm (phaseTune).
    int phaseTune( const std::string& aShorter, double aTol, double aSpan0, double aSpan1 )
    {
        int  patterns = 0;
        auto goal = [&]( double ) { return GOAL{ -aTol * 0.9, 0, aTol * 0.9 }; };

        for( int round = 0; round < 3; round++ )
        {
            std::vector<RUN> runs = runsOf( aShorter );

            if( runs.size() > 8 )
                runs.resize( 8 );

            bool done = false, any = false;

            for( const RUN& run : runs )
            {
                for( int side : { 1, -1 } )
                {
                    std::optional<TRY> r = tryRun( MODE::SKEW, run, side, goal, false, aSpan0, aSpan1 );

                    if( !r || r->gain <= 0.001 )
                        continue;

                    std::optional<TRY> c = tryRun( MODE::SKEW, run, side, goal, true, aSpan0, aSpan1 );

                    if( c && c->committed )
                    {
                        patterns++;
                        any = true;
                        done = c->tuned;
                    }

                    break;
                }

                if( any )
                    break;
            }

            if( done || !any )
                break;
        }

        return patterns;
    }

private:
    BOARD*               m_board;
    PNS_HEADLESS_SESSION m_session;
    const TUNE_OPTIONS&  m_opts;
    json&                m_changes;
};

} // namespace


TUNE_REPORT TuneGroup( BOARD* aBoard, TOOL_MANAGER* aToolMgr, const CM::MODEL& aModel, const std::string& aGroup,
                       const TUNE_OPTIONS& aOpts, json& aChanges )
{
    CM::MODEL        m = CM::PruneModel( aModel );
    const CM::GROUP* gp = nullptr;

    for( const CM::GROUP& x : m.groups )
    {
        if( x.name == aGroup )
        {
            gp = &x;
            break;
        }
    }

    if( !gp )
        throw ANALYSIS_ERROR( "No match group named \"" + aGroup + "\"" );

    const CM::GROUP& g = *gp;
    json             raw = json::array();
    TUNER            tuner( aBoard, aToolMgr, aOpts, raw );

    // only the group's own nets and chains are measured (a large board has thousands of others)
    std::set<std::string> only;

    for( const CM::MEMBER& x : g.members )
    {
        if( x.kind == "pair" )
        {
            CM::PAIR p = CM::PairKey( x.name );
            only.insert( p.P );
            only.insert( p.N );
        }
        else
        {
            only.insert( x.name );
        }
    }

    auto measure = [&]() { return CM::GroupStatus( aBoard, CM::BoardActuals( aBoard, &only ), m, g ); };

    CM::GROUP_STATUS first = measure();
    double           tol = g.tolerance;
    bool             ps = g.unit == "ps";
    int              patterns = 0;

    std::map<std::string, double> pairPhase;

    for( const CM::OBJECT& o : m.objects )
        if( o.kind == "pair" && o.phase )
            pairPhase[o.name] = *o.phase;

    std::set<std::string> phased;
    int                   passes = std::max( 1, std::min( 4, aOpts.passes ) );

    for( int pass = 0; pass < passes; pass++ )
    {
        bool work = false;

        // phase first, on the tail of the shorter line's longest run (the pair's length tuning takes the head, and
        // a pair pattern adds the same to both lines, so the phase stays)
        for( const CM::MEMBER& x : g.members )
        {
            if( x.kind != "pair" )
                continue;

            CM::GROUP_STATUS              now = measure();
            std::vector<CM::GROUP_ENTRY> two;

            for( const CM::GROUP_ENTRY& y : now.entries )
                if( y.member.kind == "pair" && y.member.name == x.name )
                    two.push_back( y );

            if( two.size() != 2 )
                continue;

            auto   pp = pairPhase.find( x.name );
            double ptol = pp != pairPhase.end() ? pp->second
                          : aOpts.phase         ? *aOpts.phase
                                                : std::max( 0.05, tol * 0.1 );

            const CM::GROUP_ENTRY& a = two[0].value <= two[1].value ? two[0] : two[1];
            const CM::GROUP_ENTRY& b = two[0].value <= two[1].value ? two[1] : two[0];

            if( b.value - a.value <= ptol )
                continue;

            double lenTol = ps ? tuner.lengthForDelay( ptol, a.label, true, ptol ) : ptol;
            int    np = tuner.phaseTune( a.label, lenTol, 0.62, 1 );

            patterns += np;

            if( np )
            {
                work = true;
                phased.insert( x.name );
            }
        }

        CM::GROUP_STATUS st = measure();

        // the longest at the start stays the target (a member tuned a hair past it does not move it)
        double target = g.targetKind.empty() || g.targetKind == "longest"
                                ? std::max( first.target, std::min( st.target, first.target + tol * 0.5 ) )
                                : st.target;

        std::set<std::string> seenPairs;

        for( const CM::GROUP_ENTRY& e : st.entries )
        {
            double shortBy = target - e.value;

            if( shortBy <= tol * 0.5 )
                continue;

            // the room under the target: aim at the target less a quarter of the tolerance
            double aim = shortBy - tol * 0.25, lo = tol * 0.7, hi = std::max( 0.001, tol * 0.2 );
            auto   toLen = [&]( double v, const std::string& net )
            {
                return ps ? tuner.lengthForDelay( v, net, e.member.kind == "pair", 0 ) : v;
            };

            if( e.member.kind == "pair" )
            {
                if( !seenPairs.insert( e.member.name ).second )
                    continue;

                // the pair as a pair: its longer line sets where it stands
                const CM::GROUP_ENTRY* longer = nullptr;

                for( const CM::GROUP_ENTRY& y : st.entries )
                {
                    if( y.member.kind == "pair" && y.member.name == e.member.name
                        && ( !longer || y.value > longer->value ) )
                    {
                        longer = &y;
                    }
                }

                double shortP = target - longer->value;

                if( shortP > tol * 0.5 )
                {
                    bool                   ph = phased.count( e.member.name ) > 0;
                    std::pair<double, int> r = tuner.lengthen( MODE::DIFFPAIR, longer->label,
                                                               toLen( shortP - tol * 0.25, longer->label ),
                                                               toLen( lo, longer->label ), toLen( hi, longer->label ),
                                                               0, ph ? 0.6 : 1 );
                    patterns += r.second;

                    if( r.second )
                        work = true;
                }

                continue;
            }

            // a chain: its member net with the most straight track takes the meanders
            std::string net = e.label;

            if( e.member.kind == "chain" )
            {
                CM::ACTUALS                               A = CM::BoardActuals( aBoard, &only );
                std::vector<std::pair<std::string, double>> ranked;

                for( auto& [name, act] : A.chains )
                {
                    if( name != e.member.name )
                        continue;

                    for( const std::string& n : act.nets )
                    {
                        double room = 0;

                        for( const RUN& r : tuner.runsOf( n ) )
                            room += r.len;

                        ranked.push_back( { n, room } );
                    }
                }

                std::stable_sort( ranked.begin(), ranked.end(),
                                  []( const auto& a, const auto& b ) { return a.second > b.second; } );

                if( ranked.empty() || !ranked[0].second )
                    continue;

                net = ranked[0].first;
            }

            std::pair<double, int> r = tuner.lengthen( MODE::SINGLE, net, toLen( aim, net ), toLen( lo, net ),
                                                       toLen( hi, net ) );
            patterns += r.second;

            if( r.second )
                work = true;
        }

        if( !work )
            break;
    }

    CM::GROUP_STATUS end = measure();
    TUNE_REPORT      rep;

    rep.group = g.name;
    rep.unit = g.unit;
    rep.target = end.target;
    rep.targetFrom = end.targetFrom;
    rep.tolerance = g.tolerance;
    rep.patterns = patterns;

    for( const CM::GROUP_ENTRY& e : end.entries )
    {
        TUNE_LINE l;
        const CM::GROUP_ENTRY* was = nullptr;

        for( const CM::GROUP_ENTRY& f : first.entries )
        {
            if( f.label == e.label )
            {
                was = &f;
                break;
            }
        }

        bool over = e.delta > g.tolerance + 1e-6;

        l.member = e.member.kind == "pair" ? e.member.name.substr( 0, e.member.name.find( '|' ) ) : e.member.name;
        l.net = e.label;
        l.before = was ? was->value : e.value;
        l.after = e.value;
        l.target = end.target;
        l.ok = e.ok;

        if( !e.ok )
        {
            l.note = over ? "longer than the target: meanders cannot shorten it (reroute it shorter, or pick it as "
                            "the target)"
                          : "not enough free room beside its tracks for the meanders it needs";
        }

        rep.lines.push_back( l );
    }

    for( const std::string& n : end.missing )
    {
        TUNE_LINE l;
        l.member = n;
        l.net = n;
        l.target = end.target;
        l.ok = false;
        l.note = "not on the board or not routed";
        rep.lines.push_back( l );
    }

    rep.ok = std::all_of( rep.lines.begin(), rep.lines.end(), []( const TUNE_LINE& l ) { return l.ok; } );

    for( json& c : foldChanges( raw ) )
        aChanges.push_back( std::move( c ) );

    return rep;
}


static void freeBoard( BOARD* aBoard )
{
    if( aBoard )
    {
        aBoard->ClearProject();
        delete aBoard;
    }
}


std::unique_ptr<BOARD, void ( * )( BOARD* )> CopyBoard( const BOARD* aBoard )
{
    std::unique_ptr<BOARD, void ( * )( BOARD* )> out( nullptr, &freeBoard );

    if( !aBoard )
        return out;

    STRING_FORMATTER   formatter;
    PCB_IO_KICAD_SEXPR io;

    io.FormatBoardToFormatter( &formatter, const_cast<BOARD*>( aBoard ), nullptr );

    // The clipboard reader's 16 MB line cap is too small for a board whose embedded files are formatted
    // on one line: the copy is read without a cap
    struct UNCAPPED_READER : public STRING_LINE_READER
    {
        UNCAPPED_READER( const std::string& aText ) : STRING_LINE_READER( aText, wxS( "board copy" ) )
        {
            m_maxLineLength = std::numeric_limits<unsigned>::max() / 2;
        }
    };

    BOARD_ITEM* parsed = nullptr;

    try
    {
        UNCAPPED_READER           reader( formatter.GetString() );
        PCB_IO_KICAD_SEXPR_PARSER parser( &reader, nullptr, nullptr );
        parsed = parser.Parse();
    }
    catch( const IO_ERROR& )
    {
        return out;
    }

    if( !parsed || parsed->Type() != PCB_T )
    {
        delete parsed;
        return out;
    }

    BOARD* copy = static_cast<BOARD*>( parsed );
    out.reset( copy );

    copy->SetFileName( aBoard->GetFileName() );

    // The project by reference only: the copy must not take over the project's board settings
    if( PROJECT* prj = aBoard->GetProject() )
        copy->SetProject( prj, true );

    const BOARD_DESIGN_SETTINGS& from = aBoard->GetDesignSettings();
    BOARD_DESIGN_SETTINGS&       bds = copy->GetDesignSettings();

    bds = from;
    bds.m_SingleTrackMeanderSettings = from.m_SingleTrackMeanderSettings;
    bds.m_DiffPairMeanderSettings = from.m_DiffPairMeanderSettings;
    bds.m_SkewMeanderSettings = from.m_SkewMeanderSettings;
    bds.m_DRCEngine = std::make_shared<DRC_ENGINE>( copy, &bds );

    try
    {
        wxFileName rules( aBoard->GetFileName() );
        rules.SetExt( FILEEXT::DesignRulesFileExtension );
        bds.m_DRCEngine->InitEngine( rules );
    }
    catch( ... )
    {
        // the router falls back to the net classes
    }

    // The router takes no copper pour as an obstacle and the lengths are measured item by item, so the copy's
    // pours are left unfilled: on a large board building their connectivity is most of the copy's cost
    for( ZONE* zone : copy->Zones() )
    {
        if( !zone->IsTeardropArea() && !zone->GetIsRuleArea() )
            zone->UnFill();
    }

    copy->BuildConnectivity();
    copy->BuildListOfNets();
    copy->SynchronizeNetsAndNetClasses( false );
    copy->SynchronizeComponentClasses( std::unordered_set<wxString>() );
    copy->SynchronizeTuningProfileProperties();
    return out;
}


json TuneReportJson( const TUNE_REPORT& r )
{
    json lines = json::array();

    for( const TUNE_LINE& l : r.lines )
    {
        json j = { { "member", l.member }, { "net", l.net },       { "before", l.before },
                   { "after", l.after },   { "target", l.target }, { "ok", l.ok } };

        if( !l.note.empty() )
            j["note"] = l.note;

        lines.push_back( j );
    }

    return { { "group", r.group },         { "unit", r.unit },           { "target", r.target },
             { "targetFrom", r.targetFrom }, { "tolerance", r.tolerance }, { "lines", lines },
             { "patterns", r.patterns },   { "ok", r.ok } };
}


json TuneGroupJson( const BOARD* aBoard, const json& aRequest )
{
    std::string group = aRequest.value( "group", std::string() );

    if( group.empty() )
        return { { "error", "Name the match group to tune (group)." } };

    CM::MODEL model = aRequest.contains( "model" ) ? CM::ModelFromJson( aRequest["model"] )
                                                   : CM::ReadModel( aRequest.value( "dru", std::string() ) );

    TUNE_OPTIONS opts;
    opts.passes = aRequest.value( "passes", 3 );
    opts.maxAmplitude = aRequest.value( "maxAmplitude", 0.0 );
    opts.minAmplitude = aRequest.value( "minAmplitude", 0.0 );
    opts.spacing = aRequest.value( "spacing", 0.0 );

    if( aRequest.contains( "phase" ) && aRequest["phase"].is_number() )
        opts.phase = aRequest["phase"].get<double>();

    auto copy = CopyBoard( aBoard );

    if( !copy )
        return { { "error", "The board could not be copied for tuning." } };

    json changes = json::array();
    json out;

    {
        // the session's tools die before the board they work on
        TOOL_MANAGER toolMgr;
        toolMgr.SetEnvironment( copy.get(), nullptr, nullptr, nullptr, nullptr );

        TUNE_REPORT rep = TuneGroup( copy.get(), &toolMgr, model, group, opts, changes );
        out = TuneReportJson( rep );
    }

    out["changes"] = changes;
    return out;
}

} // namespace ANALYSIS
