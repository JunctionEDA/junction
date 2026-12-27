/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#include "sim_live_engine.h"

#include <algorithm>
#include <cmath>
#include <limits>

#include <frame_type.h>
#include <kiway.h>
#include <project.h>
#include <reporter.h>
#include <sch_edit_frame.h>
#include <sch_line.h>
#include <sch_screen.h>
#include <sch_sheet_path.h>
#include <schematic.h>
#include <sim/simulator.h>
#include <sim/spice_circuit_model.h>
#include <sim/spice_generator.h>
#include <sim/spice_simulator.h>
#include <sim/sim_model.h>

// The shared simulation core (model estimator, wire-current solver) lives in its own change.
// When it is in the tree, CMake defines HAVE_SIM_CORE for this file and the stand-ins below
// drop out.  The stand-ins never produce numbers: they report "no value" instead.
#ifdef HAVE_SIM_CORE
#include <sim/sim_model_estimate.h>
#include <sim/sim_probe.h>
#include <sim/sim_net_states_sch.h>
#endif


SIM_LIVE_ENGINE::SIM_LIVE_ENGINE( SCH_EDIT_FRAME* aFrame ) :
        m_frame( aFrame )
{
    // ngspice is one shared instance.  Reset it only when the classic simulator window, which
    // may hold results of its own, is not open.
    bool classicOpen = m_frame->Kiway().Player( FRAME_SIMULATOR, false ) != nullptr;

    m_simulator = SIMULATOR::CreateInstance( "ngspice" );

    if( m_simulator && !classicOpen )
        m_simulator->Init();

    m_circuitModel = std::make_shared<SPICE_CIRCUIT_MODEL>( &m_frame->Schematic(), &m_frame->Kiway() );
}


SIM_LIVE_ENGINE::~SIM_LIVE_ENGINE()
{
    if( m_simulator && m_started && m_simulator->IsRunning() )
        m_simulator->Stop();
}


bool SIM_LIVE_ENGINE::Start( const wxString& aCommand, bool aEstimate, wxString* aError )
{
    m_stateInputs.clear();

    auto fail = [&]( const wxString& aMsg )
    {
        m_lastError = aMsg;

        if( aError )
            *aError = aMsg;

        return false;
    };

    if( !m_simulator )
        return fail( _( "The ngspice library could not be loaded. Check the installation." ) );

    if( m_simulator->IsRunning() )
        return fail( _( "A simulation is already running. Stop it first." ) );

    if( !m_frame->ReadyToNetlist( _( "Simulation requires a fully annotated schematic." ) ) )
        return fail( _( "Annotate the schematic, then run again." ) );

    m_frame->PrepareForNetlist();

    unsigned options = NETLIST_EXPORTER_SPICE::OPTION_DEFAULT_FLAGS;

#ifdef HAVE_SIM_CORE
    if( aEstimate )
        options |= NETLIST_EXPORTER_SPICE::OPTION_ESTIMATE_MODELS;
#else
    wxUnusedVar( aEstimate );
#endif

    WX_STRING_REPORTER reporter;

    // Free the previous run's plot before the new one, so repeated runs don't pile up vectors.
    if( !m_plotName.IsEmpty() )
    {
        long noiseNumber = 0;

        if( m_plotName.StartsWith( wxS( "noise" ) ) && m_plotName.Mid( 5 ).ToLong( &noiseNumber ) )
        {
            m_simulator->Command( wxString::Format( wxS( "destroy noise%ld" ), noiseNumber + 1 ).ToStdString() );
        }

        m_simulator->Command( "destroy " + m_plotName.ToStdString() );
        m_plotName.clear();
    }

    Clear();

    bool attached = m_simulator->Attach( m_circuitModel, aCommand, options, m_frame->Prj().GetProjectPath(), reporter );

    m_frame->RefreshConnectivity( true );

    if( !attached || reporter.HasMessageOfSeverity( RPT_SEVERITY_ERROR | RPT_SEVERITY_UNDEFINED ) )
    {
        wxString msg = reporter.GetMessages();
        msg.Trim();

        if( msg.IsEmpty() )
            msg = _( "The netlist could not be written. Check the simulation models of the parts." );

        return fail( msg );
    }

    m_command = aCommand.IsEmpty() ? m_circuitModel->GetSchTextSimCommand() : aCommand;
    m_simType = SPICE_CIRCUIT_MODEL::CommandToSimType( m_command );

    if( m_simType == ST_UNKNOWN )
        return fail( _( "Pick an analysis, or add a simulation directive to the schematic." ) );

    buildPinMap();

    m_estimates.clear();

#ifdef HAVE_SIM_CORE
    for( const SIM_ESTIMATE& estimate : m_circuitModel->GetEstimates() )
    {
        if( estimate.simulated )
            m_estimates.push_back( { wxString::FromUTF8( estimate.ref ), wxString::FromUTF8( estimate.source ) } );
    }
#endif

    m_plotBefore = m_simulator->CurrentPlotName();
    m_idlePolls = 0;
    m_lastError.clear();

    std::unique_lock<std::mutex> lock( m_simulator->GetMutex(), std::try_to_lock );

    if( !lock.owns_lock() )
        return fail( _( "Another simulation is already running." ) );

    m_started = m_simulator->Run();

    if( !m_started )
        return fail( _( "ngspice did not start the analysis. See the classic simulator's console." ) );

    return true;
}


bool SIM_LIVE_ENGINE::IsRunning()
{
    return m_simulator && m_started && m_simulator->IsRunning();
}


void SIM_LIVE_ENGINE::Stop()
{
    if( m_simulator && m_simulator->IsRunning() )
        m_simulator->Stop();
}


bool SIM_LIVE_ENGINE::PollFinished()
{
    if( !m_started || !m_simulator )
        return false;

    if( m_simulator->IsRunning() )
    {
        m_idlePolls = 0;
        return false;
    }

    // bg_run starts its thread asynchronously: right after Run() ngspice can still report idle.
    // Wait for the new plot to appear, or for a few idle polls if the run failed to make one.
    bool newPlot = m_simulator->CurrentPlotName() != m_plotBefore;

    if( !newPlot && ++m_idlePolls < 10 )
        return false;

    m_started = false;

    if( !newPlot )
    {
        m_lastError = _( "The analysis produced no results. Check the netlist in the classic "
                         "simulator's console." );
        return true;
    }

    collectResults();
    return true;
}


void SIM_LIVE_ENGINE::Clear()
{
    m_stateInputs.clear();
    m_hasResults = false;
    m_xAxis.clear();
    m_cache.clear();
}


void SIM_LIVE_ENGINE::collectResults()
{
    m_plotName = m_simulator->CurrentPlotName();
    m_cache.clear();

    // A noise run leaves the integrated plot (even noiseN) current; the spectra are in the odd one.
    long noiseNumber = 0;

    if( m_simType == ST_NOISE && m_plotName.StartsWith( wxS( "noise" ) ) && m_plotName.Mid( 5 ).ToLong( &noiseNumber )
        && noiseNumber % 2 == 0 )
    {
        m_plotName = wxString::Format( wxS( "noise%ld" ), noiseNumber - 1 );
        m_simulator->Command( "setplot " + m_plotName.ToStdString() );
    }
    m_xAxis.clear();

    wxString xAxisName = m_simulator->GetXAxis( m_simType );

    if( !xAxisName.IsEmpty() )
        m_xAxis = m_simulator->GetRealVector( xAxisName.ToStdString() );

    m_hasResults = true;

    if( m_simType == ST_OP )
        applyOperatingPoint();
}


void SIM_LIVE_ENGINE::applyOperatingPoint()
{
    // The same values the classic simulator writes on the schematic after an operating point.
    SCHEMATIC& schematic = m_frame->Schematic();
    schematic.ClearOperatingPoints();

    for( const std::string& vec : m_simulator->AllVectors() )
    {
        std::vector<double> values = m_simulator->GetRealVector( vec, 1 );

        if( values.empty() )
            continue;

        wxString       signal;
        SIM_TRACE_TYPE type = m_circuitModel->VectorToSignal( vec, signal );

        if( type == SPT_VOLTAGE || type == SPT_CURRENT || type == SPT_POWER )
            signal = signal.SubString( 2, signal.Length() - 2 );

        if( type == SPT_POWER )
            signal += wxS( ":power" );

        schematic.SetOperatingPoint( signal, values[0] );
    }

    m_frame->RefreshOperatingPointDisplay();
}


void SIM_LIVE_ENGINE::buildPinMap()
{
    m_pinSignals.clear();
    m_itemNames.clear();

    for( const SPICE_ITEM& item : m_circuitModel->GetItems() )
    {
        if( !item.model )
            continue;

        wxString ref = wxString::FromUTF8( item.refName );
        m_itemNames[ref] = wxString::FromUTF8( item.model->SpiceGenerator().ItemName( item ) );

        std::vector<std::string> names = item.model->SpiceGenerator().CurrentNames( item );
        const auto&              pins = item.model->GetPins();

        if( names.size() == 1 && pins.size() == 2 )
        {
            // A two-terminal current flows into the first model pin and out of the second.
            m_pinSignals[ref + ':' + wxString::FromUTF8( pins[0].get().symbolPinNumber )] = {
                wxString::FromUTF8( names[0] ), 1.0
            };
            m_pinSignals[ref + ':' + wxString::FromUTF8( pins[1].get().symbolPinNumber )] = {
                wxString::FromUTF8( names[0] ), -1.0
            };
        }
        else if( names.size() == pins.size() )
        {
            // Terminal currents (.probe alli) flow into the device at each pin.
            for( size_t i = 0; i < pins.size(); ++i )
            {
                m_pinSignals[ref + ':' + wxString::FromUTF8( pins[i].get().symbolPinNumber )] = {
                    wxString::FromUTF8( names[i] ), 1.0
                };
            }
        }
    }

#ifdef HAVE_SIM_CORE
    // Estimated parts are subcircuits "X<ref>" with a sense source on each pin (sim_model_estimate.cpp).
    for( const SIM_ESTIMATE& est : m_circuitModel->GetEstimates() )
    {
        if( !est.simulated )
            continue;

        wxString    ref = wxString::FromUTF8( est.ref );
        if( !m_itemNames.count( ref ) )
            m_itemNames[ref] = wxString::FromUTF8( "X" + est.ref );

        std::string item = m_itemNames[ref].ToStdString();

        for( const std::string& pin : est.ports )
        {
            std::string vec = est.CurrentVector( item, pin );

            if( !vec.empty() )
                m_pinSignals[ref + ':' + wxString::FromUTF8( pin )] = { wxString::FromUTF8( vec ), 1.0 };
        }
    }
#endif
}


int SIM_LIVE_ENGINE::GetPointCount() const
{
    if( !m_hasResults )
        return 0;

    return m_xAxis.empty() ? 1 : (int) m_xAxis.size();
}


wxString SIM_LIVE_ENGINE::GetXUnits() const
{
    switch( m_simType )
    {
    case ST_TRAN: return wxS( "s" );
    case ST_AC:
    case ST_NOISE:
    case ST_SP:
    case ST_FFT: return wxS( "Hz" );
    case ST_DC:
    {
        SPICE_DC_PARAMS src1, src2;

        if( m_circuitModel->ParseDCCommand( m_command, &src1, &src2 ) && src1.m_source.Upper().StartsWith( 'I' ) )
        {
            return wxS( "A" );
        }

        return wxS( "V" );
    }
    default: return wxEmptyString;
    }
}


bool SIM_LIVE_ENGINE::GetSignal( const wxString& aSignal, std::vector<double>& aValues )
{
    if( !m_hasResults || !m_simulator )
        return false;

    if( auto it = m_cache.find( aSignal ); it != m_cache.end() )
    {
        aValues = it->second;
        return !aValues.empty();
    }

    wxString vector = aSignal;

    // ngspice names a dissipation "<item>:power"
    if( aSignal.Upper().StartsWith( wxS( "P(" ) ) )
        vector = aSignal.AfterFirst( '(' ).BeforeLast( ')' ) + wxS( ":power" );

    std::string name = vector.ToStdString();
    int         len = m_xAxis.empty() ? 1 : (int) m_xAxis.size();

    switch( m_simType )
    {
    case ST_AC:
    case ST_NOISE:
    case ST_SP:
    case ST_FFT: aValues = m_simulator->GetGainVector( name, len ); break;
    case ST_DC: aValues = m_simulator->GetGainVector( name, -1 ); break;
    default: aValues = m_simulator->GetRealVector( name, len ); break;
    }

    m_cache[aSignal] = aValues;
    return !aValues.empty();
}


bool SIM_LIVE_ENGINE::GetValue( const wxString& aSignal, int aIndex, double* aValue )
{
    std::vector<double> values;

    if( !GetSignal( aSignal, values ) )
        return false;

    aIndex = std::clamp( aIndex, 0, (int) values.size() - 1 );
    *aValue = values[aIndex];
    return true;
}


wxString SIM_LIVE_ENGINE::NetSignal( const wxString& aNetName )
{
    wxString spiceNet = aNetName;
    NETLIST_EXPORTER_SPICE::ConvertToSpiceMarkup( &spiceNet );
    return wxString::Format( wxS( "V(%s)" ), spiceNet );
}


bool SIM_LIVE_ENGINE::PinSignal( const wxString& aRef, const wxString& aPinNumber, wxString* aSignal,
                                 double* aSign ) const
{
    auto it = m_pinSignals.find( aRef + ':' + aPinNumber );

    if( it == m_pinSignals.end() )
        return false;

    *aSignal = it->second.signal;
    *aSign = it->second.sign;
    return true;
}


wxString SIM_LIVE_ENGINE::PowerSignal( const wxString& aRef ) const
{
    auto it = m_itemNames.find( aRef );

    if( it == m_itemNames.end() || it->second.IsEmpty() || it->second.StartsWith( 'A' ) )
        return wxEmptyString;

    return wxString::Format( wxS( "P(%s)" ), it->second );
}


std::map<wxString, double> SIM_LIVE_ENGINE::PinCurrents( const SCH_SHEET_PATH& aSheet, const wxString& aNet,
                                                         int aIndex )
{
    std::map<wxString, double> currents;
    wxString                   variant = m_frame->Schematic().GetCurrentVariant();

    for( SCH_ITEM* item : aSheet.LastScreen()->Items().OfType( SCH_SYMBOL_T ) )
    {
        SCH_SYMBOL* symbol = static_cast<SCH_SYMBOL*>( item );
        wxString    ref = symbol->GetRef( &aSheet );

        if( ref.StartsWith( '#' ) || symbol->ResolveExcludedFromSim( &aSheet, variant ) )
            continue;

        for( SCH_PIN* pin : symbol->GetPins( &aSheet ) )
        {
            std::optional<wxString> net = pin->GetConnectionName( &aSheet );

            if( !net || *net != aNet )
                continue;

            wxString signal;
            double   sign = 1.0;
            double   value = 0.0;

            if( PinSignal( ref, pin->GetNumber(), &signal, &sign ) && GetValue( signal, aIndex, &value ) )
            {
                currents[ref + ':' + pin->GetNumber()] = sign * value;
            }
        }
    }

    return currents;
}


std::vector<SIM_LIVE_SEGMENT> SIM_LIVE_ENGINE::WireCurrents( const SCH_SHEET_PATH& aSheet, const wxString& aNet,
                                                             int aIndex )
{
    std::vector<SIM_LIVE_SEGMENT> segments;

    // AC magnitudes have no sign, so Kirchhoff's law over them would be wrong.
    if( !m_hasResults || m_simType == ST_AC || m_simType == ST_NOISE || m_simType == ST_SP || m_simType == ST_FFT )
    {
        return segments;
    }

#ifdef HAVE_SIM_CORE
    std::map<wxString, double> pins = PinCurrents( aSheet, aNet, aIndex );

    for( const SIM_WIRE_CURRENT& wc : SIM_PROBE::WireCurrents( aSheet, aNet, pins ) )
        segments.push_back( { wc.wire, wc.start, wc.end, wc.current, wc.dir } );
#else
    // Stand-in until the wire-current solver is in the tree: list the net's segments with no
    // value, so the canvas shows the path but no made-up current.
    wxUnusedVar( aIndex );

    for( SCH_ITEM* item : aSheet.LastScreen()->Items().OfType( SCH_LINE_T ) )
    {
        SCH_LINE* line = static_cast<SCH_LINE*>( item );

        if( !line->IsWire() )
            continue;

        std::optional<wxString> net = line->GetConnectionName( &aSheet );

        if( net && *net == aNet )
        {
            segments.push_back( { line->m_Uuid, line->GetStartPoint(), line->GetEndPoint(),
                                  std::numeric_limits<double>::quiet_NaN(), 1 } );
        }
    }
#endif

    return segments;
}


bool SIM_LIVE_ENGINE::SegmentCurrentSeries( const SCH_SHEET_PATH& aSheet, const wxString& aNet, const KIID& aWire,
                                            std::vector<double>& aValues )
{
    aValues.clear();
    int  count = GetPointCount();
    bool any = false;

    for( int i = 0; i < count; ++i )
    {
        double value = std::numeric_limits<double>::quiet_NaN();

        for( const SIM_LIVE_SEGMENT& seg : WireCurrents( aSheet, aNet, i ) )
        {
            if( seg.wire == aWire )
            {
                if( seg.current == seg.current )
                {
                    value = std::abs( seg.current ) * seg.Flow();
                    any = true;
                }

                break;
            }
        }

        aValues.push_back( value );
    }

    return any;
}


bool SIM_LIVE_ENGINE::IsEstimated( const wxString& aRef, wxString* aSource ) const
{
    for( const SIM_LIVE_ESTIMATE& estimate : m_estimates )
    {
        if( estimate.ref == aRef )
        {
            if( aSource )
                *aSource = estimate.source;

            return true;
        }
    }

    return false;
}


wxString SIM_LIVE_ENGINE::FormatValue( double aValue, const wxString& aUnit )
{
    if( !std::isfinite( aValue ) )
        return wxS( "--" );

    static const struct
    {
        double         scale;
        const wchar_t* prefix;
    } prefixes[] = { { 1e12, L"T" }, { 1e9, L"G" },       { 1e6, L"M" },  { 1e3, L"k" },   { 1.0, L"" },
                     { 1e-3, L"m" }, { 1e-6, L"\u00B5" }, { 1e-9, L"n" }, { 1e-12, L"p" }, { 1e-15, L"f" } };

    double magnitude = std::abs( aValue );

    if( magnitude < 1e-15 )
        return wxString::Format( wxS( "0 %s" ), aUnit );

    for( const auto& p : prefixes )
    {
        if( magnitude >= p.scale * 0.9995 || p.scale == 1e-15 )
        {
            double scaled = aValue / p.scale;
            double absScaled = std::abs( scaled );
            int    decimals = absScaled >= 100 ? 0 : absScaled >= 10 ? 1 : 2;

            return wxString::Format( wxS( "%.*f %s%s" ), decimals, scaled, p.prefix, aUnit );
        }
    }

    return wxString::Format( wxS( "%g %s" ), aValue, aUnit );
}


std::vector<SIM_LIVE_NET_STATE> SIM_LIVE_ENGINE::NetStates( const wxString& aNet, int aIndex, wxString* aNote )
{
    std::vector<SIM_LIVE_NET_STATE> out;

#ifdef HAVE_SIM_CORE
    auto it = m_stateInputs.find( aNet );

    if( it == m_stateInputs.end() )
    {
        NET_STATE_INPUT in;
        wxString        err;

        if( !SIM_NET_STATES_SCH::Input( m_frame->Schematic(), aNet, nullptr, &in, &err ) )
        {
            if( aNote )
                *aNote = err;

            return out;
        }

        it = m_stateInputs.emplace( aNet, std::move( in ) ).first;
    }

    NET_STATE_INPUT in = it->second;
    double          v = 0.0;

    if( m_hasResults && m_simType != ST_AC && m_simType != ST_NOISE && GetValue( NetSignal( aNet ), aIndex, &v )
        && std::isfinite( v ) )
    {
        in.measured = NET_STATE_FACT( v, "simulation" );

        // a resistor's far end that is no rail still has a simulated voltage
        for( NET_STATE_RESISTOR& r : in.resistors )
        {
            double far = 0.0;

            if( !r.otherV.has() && !in.rails.count( r.otherNet ) && !r.otherNet.empty()
                && GetValue( NetSignal( wxString::FromUTF8( r.otherNet ) ), aIndex, &far ) && std::isfinite( far ) )
            {
                r.otherV = NET_STATE_FACT( far, "simulation" );
            }
        }
    }

    NET_STATE_RESULT result = NET_STATES::Analyze( in );
    auto             volts = []( double aV )
    {
        return FormatValue( aV, wxS( "V" ) );
    };

    for( const NET_STATE& st : result.states )
    {
        SIM_LIVE_NET_STATE line;
        wxString           tilde = st.estimated ? wxS( "~" ) : wxString();

        line.name = wxString::FromUTF8( st.name );
        line.now = st.matches;
        line.estimated = st.estimated;

        if( std::isfinite( st.vmin ) && std::isfinite( st.vmax ) && !( std::isfinite( st.voltage ) ) )
            line.value = tilde + volts( st.vmin ) + _( " to " ) + volts( st.vmax );
        else if( std::isfinite( st.voltage ) )
            line.value = tilde + volts( st.voltage );
        else
            line.value = st.kind == "floating" ? _( "floating" ) : wxString( wxS( "--" ) );

        // what the inputs read: once when they agree
        std::vector<const NET_STATE_READING*> known;

        for( const NET_STATE_READING& r : st.readings )
        {
            if( !r.reads.empty() && r.reads != "unknown" )
                known.push_back( &r );
        }

        bool agree = std::all_of( known.begin(), known.end(),
                                  [&]( const NET_STATE_READING* r ) { return r->reads == known[0]->reads; } );

        if( !known.empty() && agree )
        {
            line.reads = known[0]->reads.find( "range" ) != std::string::npos
                                 ? wxString::FromUTF8( known[0]->reads )
                                 : wxString::Format( _( "reads %s" ), wxString::FromUTF8( known[0]->reads ) );
        }
        else
        {
            for( const NET_STATE_READING* r : known )
            {
                line.reads += ( line.reads.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) )
                              + wxString::FromUTF8( r->label + " " + r->reads );
            }
        }

        for( const std::string& c : st.conditions )
            line.detail += wxString::FromUTF8( c ) + wxS( "\n" );

        for( const NET_STATE_CURRENT& c : st.currents )
        {
            if( c.current != 0 )
                line.detail += wxString::Format( _( "Into %s: %s\n" ), wxString::FromUTF8( c.pin ),
                                                 FormatValue( c.current, wxS( "A" ) ) );
        }

        line.detail += st.estimated ? wxString::Format( _( "Estimated from %s" ), wxString::FromUTF8( st.source ) )
                                    : wxString::Format( _( "From %s" ), wxString::FromUTF8( st.source ) );
        out.push_back( line );
    }

    // the state the run is in first
    std::stable_partition( out.begin(), out.end(), []( const SIM_LIVE_NET_STATE& l ) { return l.now; } );

    if( aNote && !result.notes.empty() )
        *aNote = wxString::FromUTF8( result.notes.front() );
#else
    wxUnusedVar( aNet );
    wxUnusedVar( aIndex );

    if( aNote )
        *aNote = _( "Net states need the simulation core, which this build lacks." );
#endif

    return out;
}


wxString SIM_LIVE_ENGINE::UnitOf( const wxString& aSignal )
{
    switch( (wxChar) aSignal.Upper()[0] )
    {
    case 'V': return wxS( "V" );
    case 'I': return wxS( "A" );
    case 'P': return wxS( "W" );
    default: return wxEmptyString;
    }
}
