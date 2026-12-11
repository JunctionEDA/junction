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

#include "dialog_autoroute.h"
#include "autoroute/ar_router.h"
#include "autoroute/ar_router_util.h"

#include <atomic>
#include <mutex>
#include <thread>

#include <board.h>
#include <board_commit.h>
#include <board_design_settings.h>
#include <confirm.h>
#include <connectivity/connectivity_data.h>
#include <dialog_shim.h>
#include <footprint.h>
#include <netclass.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_edit_frame.h>
#include <pcb_track.h>
#include <project/net_settings.h>
#include <ratsnest/ratsnest_data.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <tools/pcb_selection_tool.h>
#include <zone.h>

#include <wx/button.h>
#include <wx/checkbox.h>
#include <wx/choice.h>
#include <wx/gauge.h>
#include <wx/sizer.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>
#include <wx/timer.h>
#include <wx/wrapsizer.h>

namespace ANALYSIS
{

namespace
{

wxString u8( const std::string& s )
{
    return wxString::FromUTF8( s );
}

std::string plural( size_t n, const char* aWord )
{
    return std::to_string( n ) + " " + aWord + ( n == 1 ? "" : "s" );
}

std::string fixed( double v, int n )
{
    return AR::jsToFixed( v, n );
}

struct EFFORT
{
    const char* label;
    int         passes;
    double      timeMs;
};

// router/ui.ts EFFORT
const EFFORT EFFORTS[] = { { "Fast — one pass, up to 20 s", 1, 20000 },
                           { "Normal — three passes, up to 1 min", 3, 60000 },
                           { "Thorough — six passes, up to 4 min", 6, 240000 } };

/// The nets of the selection: connected items give theirs, a footprint every net of its pads.
std::vector<std::string> selectedNets( PCB_EDIT_FRAME* aFrame )
{
    std::vector<std::string> out;
    auto add = [&]( const BOARD_CONNECTED_ITEM* c )
    {
        if( c && c->GetNetCode() > 0 )
        {
            std::string n = c->GetNetname().ToStdString();

            if( std::find( out.begin(), out.end(), n ) == out.end() )
                out.push_back( n );
        }
    };

    for( EDA_ITEM* it : aFrame->GetToolManager()->GetTool<PCB_SELECTION_TOOL>()->GetSelection() )
    {
        if( const FOOTPRINT* fp = dynamic_cast<const FOOTPRINT*>( it ) )
        {
            for( const PAD* p : fp->Pads() )
                add( p );
        }
        else
        {
            add( dynamic_cast<const BOARD_CONNECTED_ITEM*>( it ) );
        }
    }

    return out;
}

/// The ratsnest lines of the board, or of these nets only.
int unrouted( BOARD* aBoard, const std::vector<std::string>* aNets )
{
    std::shared_ptr<CONNECTIVITY_DATA> conn = aBoard->GetConnectivity();

    if( !aNets )
        return (int) conn->GetUnconnectedCount( false );

    int n = 0;

    for( const std::string& net : *aNets )
    {
        if( NETINFO_ITEM* ni = aBoard->FindNet( wxString::FromUTF8( net ) ) )
        {
            if( RN_NET* rn = conn->GetRatsnestForNet( ni->GetNetCode() ) )
                n += (int) rn->GetEdges().size();
        }
    }

    return n;
}


/// The options (router/ui.ts openDialog).
class DIALOG_AUTOROUTE : public DIALOG_SHIM
{
public:
    DIALOG_AUTOROUTE( PCB_EDIT_FRAME* aFrame, const AR::MDoc& aDoc, int aAll, const std::vector<std::string>& aSel, int aSelCount ) :
            DIALOG_SHIM( aFrame, wxID_ANY, _( "Autoroute" ), wxDefaultPosition, wxDefaultSize,
                         wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER ),
            m_sel( aSel )
    {
        wxBoxSizer*      top = new wxBoxSizer( wxVERTICAL );
        wxFlexGridSizer* form = new wxFlexGridSizer( 2, 8, 10 );
        form->AddGrowableCol( 1 );

        auto row = [&]( const wxString& aLabel, wxWindow* aCtrl )
        {
            form->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
            form->Add( aCtrl, 1, wxEXPAND );
        };
        auto rowSizer = [&]( const wxString& aLabel, wxSizer* aSizer )
        {
            form->Add( new wxStaticText( this, wxID_ANY, aLabel ), 0, wxALIGN_CENTER_VERTICAL );
            form->Add( aSizer, 1, wxEXPAND );
        };

        m_scope = new wxChoice( this, wxID_ANY );
        m_scope->Append( u8( "All unrouted nets (" + plural( aAll, "connection" ) + ")" ) );

        if( aSelCount )
        {
            m_scope->Append( u8( "Nets of the selection (" + plural( aSelCount, "connection" ) + ")" ) );
            m_scope->SetSelection( 1 );
        }
        else
        {
            m_scope->SetSelection( 0 );
        }

        row( _( "Route:" ), m_scope );

        wxWrapSizer* layers = new wxWrapSizer( wxHORIZONTAL );

        for( const std::string& name : aDoc.copper )
        {
            const std::string* type = aDoc.layerType.get( name );
            wxCheckBox*        c = new wxCheckBox( this, wxID_ANY, u8( name ) );
            c->SetValue( !type || *type != "power" );
            layers->Add( c, 0, wxRIGHT | wxBOTTOM, 8 );
            m_layers.push_back( { name, c } );
        }

        rowSizer( _( "Layers:" ), layers );

        m_vias = new wxCheckBox( this, wxID_ANY, wxEmptyString );
        m_vias->SetValue( aDoc.copper.size() > 1 );
        row( _( "Place vias:" ), m_vias );
        m_rip = new wxCheckBox( this, wxID_ANY, wxEmptyString );
        m_rip->SetValue( true );
        row( _( "Rip up and retry:" ), m_rip );
        m_zones = new wxCheckBox( this, wxID_ANY, wxEmptyString );
        m_zones->SetValue( true );
        row( _( "Connect to zones:" ), m_zones );
        // the router plans ground and high-current supply pours itself (ar_pours.cpp); on by default on a board that
        // has no copper pour yet
        bool poured = false;

        for( const AR::MItem& it : aDoc.items )
            poured = poured || ( it.kind == AR::MItem::ZONE && !it.zone.keepout && !it.zone.teardrop && !it.zone.net.empty() );

        m_pours = new wxCheckBox( this, wxID_ANY, _( "Ground and high-current supplies" ) );
        m_pours->SetValue( !poured );
        m_pours->SetToolTip( _( "Pour the ground on the outer layers (and the first inner layer), give each supply that carries "
                                "a high current (Constraint Manager current, or a wide net class) a pour round a track as "
                                "wide as its current needs or an inner plane, with via arrays and stitching vias." ) );
        row( _( "Add pours:" ), m_pours );

        m_effort = new wxChoice( this, wxID_ANY );

        for( const EFFORT& e : EFFORTS )
            m_effort->Append( u8( e.label ) );

        m_effort->SetSelection( 1 );
        row( _( "Effort:" ), m_effort );
        top->Add( form, 0, wxEXPAND | wxALL, 10 );

        const AR::MSettings& d = aDoc.settings;
        wxStaticText*       note = new wxStaticText( this, wxID_ANY,
                u8( "Track width, clearance and via size come from each net's class in Board Setup (Default: "
                    + AR::num( d.trackWidth ) + " mm tracks, " + AR::num( d.clearance ) + " mm clearance, "
                    + AR::num( d.viaDiameter ) + "/" + AR::num( d.viaDrill )
                    + " mm vias). Existing tracks are kept and never moved." ) );
        note->Wrap( FromDIP( 440 ) );
        top->Add( note, 0, wxLEFT | wxRIGHT | wxBOTTOM, 10 );

        if( AR::PROVENANCE_CONNECTIONS )
        {
            wxStaticText* prov = new wxStaticText( this, wxID_ANY,
                    u8( "Rule-based line-probe router; its route scoring was fitted on "
                        + std::to_string( AR::PROVENANCE_CONNECTIONS ) + " hand-routed connections from "
                        + std::to_string( AR::PROVENANCE_BOARDS ) + " open hardware boards." ) );
            prov->Wrap( FromDIP( 440 ) );
            top->Add( prov, 0, wxLEFT | wxRIGHT | wxBOTTOM, 10 );
        }

        wxStdDialogButtonSizer* buttons = new wxStdDialogButtonSizer();
        wxButton*               ok = new wxButton( this, wxID_OK, _( "Route" ) );
        buttons->AddButton( ok );
        buttons->AddButton( new wxButton( this, wxID_CANCEL ) );
        buttons->Realize();
        top->Add( buttons, 0, wxEXPAND | wxALL, 10 );
        ok->SetDefault();

        SetSizerAndFit( top );
        finishDialogSettings();
    }

    bool TransferDataFromWindow() override
    {
        m_opts = AR::RouteOptions();

        for( const auto& [name, c] : m_layers )
        {
            if( c->GetValue() )
                m_opts.layers.push_back( name );
        }

        if( m_opts.layers.empty() )
        {
            DisplayError( this, _( "Pick at least one layer." ) );
            return false;
        }

        if( m_scope->GetSelection() == 1 )
        {
            m_opts.hasNets = true;
            m_opts.nets = m_sel;
        }

        const EFFORT& e = EFFORTS[std::max( 0, m_effort->GetSelection() )];
        m_opts.allowVias = m_vias->GetValue();
        m_opts.ripUp = m_rip->GetValue();
        m_opts.zones = m_zones->GetValue() || m_pours->GetValue();
        m_opts.pours.on = m_pours->GetValue();
        m_opts.passes = e.passes;
        m_opts.timeMs = e.timeMs;
        return true;
    }

    const AR::RouteOptions& Options() const { return m_opts; }

private:
    std::vector<std::string>                    m_sel;
    wxChoice*                                   m_scope = nullptr;
    wxChoice*                                   m_effort = nullptr;
    wxCheckBox*                                 m_vias = nullptr;
    wxCheckBox*                                 m_rip = nullptr;
    wxCheckBox*                                 m_zones = nullptr;
    wxCheckBox*                                 m_pours = nullptr;
    std::vector<std::pair<std::string, wxCheckBox*>> m_layers;
    AR::RouteOptions                            m_opts;
};


/// The run on a worker thread, with its progress (router/ui.ts runWithProgress): Stop and keep lays down what is routed
/// so far; Cancel changes nothing.
class DIALOG_AUTOROUTE_PROGRESS : public DIALOG_SHIM
{
public:
    DIALOG_AUTOROUTE_PROGRESS( wxWindow* aParent, std::unique_ptr<AR::MDoc> aDoc, const AR::RouteOptions& aOpts ) :
            DIALOG_SHIM( aParent, wxID_ANY, _( "Autorouting..." ), wxDefaultPosition, wxDefaultSize, wxCAPTION ),
            m_doc( std::move( aDoc ) ),
            m_opts( aOpts ),
            m_timer( this )
    {
        wxBoxSizer* top = new wxBoxSizer( wxVERTICAL );
        m_text = new wxStaticText( this, wxID_ANY, _( "Reading the board..." ), wxDefaultPosition,
                                   wxSize( FromDIP( 400 ), -1 ), wxST_ELLIPSIZE_END );
        top->Add( m_text, 0, wxEXPAND | wxALL, 10 );
        m_gauge = new wxGauge( this, wxID_ANY, 1000, wxDefaultPosition, wxSize( FromDIP( 400 ), FromDIP( 10 ) ) );
        top->Add( m_gauge, 0, wxEXPAND | wxLEFT | wxRIGHT, 10 );
        wxStaticText* note = new wxStaticText( this, wxID_ANY,
                                               _( "Stop and keep lays down what is routed so far. Cancel changes nothing." ) );
        top->Add( note, 0, wxALL, 10 );

        wxBoxSizer* buttons = new wxBoxSizer( wxHORIZONTAL );
        buttons->AddStretchSpacer();
        wxButton* stop = new wxButton( this, wxID_ANY, _( "Stop and Keep" ) );
        wxButton* cancel = new wxButton( this, wxID_CANCEL, _( "Cancel" ) );
        buttons->Add( stop, 0, wxRIGHT, 6 );
        buttons->Add( cancel, 0 );
        top->Add( buttons, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 10 );
        SetSizerAndFit( top );
        Centre();

        stop->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { halt( false ); } );
        cancel->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { halt( true ); } );
        Bind( wxEVT_CLOSE_WINDOW, [this]( wxCloseEvent& ) { halt( true ); } );
        Bind( wxEVT_TIMER, [this]( wxTimerEvent& ) { poll(); } );

        m_thread = std::thread(
                [this]()
                {
                    try
                    {
                        AR::RouteResult r = AR::Route(
                                *m_doc, m_opts,
                                [this]( const AR::Progress& p )
                                {
                                    std::lock_guard<std::mutex> lock( m_mutex );
                                    m_progress = p;
                                    m_have = true;
                                },
                                [this]( AR::Router* aRouter )
                                {
                                    std::lock_guard<std::mutex> lock( m_mutex );
                                    m_router = aRouter;

                                    if( aRouter && m_halt )
                                        aRouter->stopped = true;
                                } );
                        std::lock_guard<std::mutex> lock( m_mutex );
                        m_result = std::move( r );
                    }
                    catch( const std::exception& e )
                    {
                        std::lock_guard<std::mutex> lock( m_mutex );
                        m_error = e.what();
                    }

                    m_done = true;
                } );

        m_timer.Start( 100 );
    }

    ~DIALOG_AUTOROUTE_PROGRESS()
    {
        m_timer.Stop();

        if( m_thread.joinable() )
        {
            halt( true );
            m_thread.join();
        }
    }

    bool                   Cancelled() const { return m_cancelled; }
    const AR::RouteResult& Result() const { return m_result; }
    const std::string&     Error() const { return m_error; }

private:
    void halt( bool aCancel )
    {
        std::lock_guard<std::mutex> lock( m_mutex );
        m_halt = true;

        if( aCancel )
            m_cancelled = true;

        if( m_router )
            m_router->stopped = true;

        m_text->SetLabel( aCancel ? _( "Cancelling..." ) : _( "Stopping..." ) );
    }

    void poll()
    {
        if( m_done )
        {
            m_timer.Stop();

            if( m_thread.joinable() )
                m_thread.join();

            EndModal( m_cancelled ? wxID_CANCEL : wxID_OK );
            return;
        }

        std::lock_guard<std::mutex> lock( m_mutex );

        if( m_have && !m_halt )
        {
            const AR::Progress& p = m_progress;
            m_gauge->SetValue( (int) ( 1000.0 * p.done / std::max( 1, p.total ) ) );
            m_text->SetLabel( u8( "Pass " + std::to_string( p.pass + 1 ) + ": " + std::to_string( p.routed ) + " of "
                                  + plural( p.total, "connection" ) + " routed — " + p.net ) );
        }
    }

    std::unique_ptr<AR::MDoc> m_doc;
    AR::RouteOptions          m_opts;
    wxTimer                   m_timer;
    wxStaticText*             m_text = nullptr;
    wxGauge*                  m_gauge = nullptr;
    std::thread               m_thread;
    std::mutex                m_mutex;
    AR::Progress              m_progress;
    bool                      m_have = false;
    AR::Router*               m_router = nullptr;
    bool                      m_halt = false;
    bool                      m_cancelled = false;
    std::atomic<bool>         m_done{ false };
    AR::RouteResult           m_result;
    std::string               m_error;
};


/// router/ui.ts summaryText.
std::string summaryText( const AR::RouteResult& s )
{
    if( !s.total )
        return "Autoroute: nothing to route — every connection in scope is already made";

    std::string t = "Autoroute: " + std::to_string( s.routed ) + " of " + plural( s.total, "connection" ) + " routed, "
                    + plural( s.segments, "track segment" ) + ", " + plural( s.vias, "via" );

    if( !s.failed.empty() )
        t += " — " + std::to_string( s.failed.size() ) + " left unrouted";

    if( s.pairs && !s.pairs->empty() )
    {
        size_t c = 0;

        for( const AR::PairReport& p : *s.pairs )
            c += p.coupled ? 1 : 0;

        t += ". " + std::to_string( c ) + " of " + plural( s.pairs->size(), "differential pair" ) + " coupled";
    }

    if( s.impedance && !s.impedance->empty() )
    {
        size_t a = 0;

        for( const AR::ImpedanceReport& z : *s.impedance )
            a += z.applied ? 1 : 0;

        t += ". Impedance: " + std::to_string( a ) + " of " + plural( s.impedance->size(), "net group" )
             + " sized from the stackup"
             + ( a < s.impedance->size() ? " (the rest need a width this board cannot carry)" : "" );
    }

    if( s.matched && !s.matched->empty() )
    {
        size_t all = 0, ok = 0;

        for( const AR::MatchReport& g : *s.matched )
        {
            for( const auto& m : g.members )
            {
                all++;
                ok += m.matched ? 1 : 0;
            }
        }

        t += ". Length matching: " + std::to_string( ok ) + " of " + std::to_string( all ) + " within tolerance";
    }

    return t;
}

} // namespace


void RunAutoroute( PCB_EDIT_FRAME* aFrame )
{
    BOARD* board = aFrame->GetBoard();
    const int all = unrouted( board, nullptr );

    if( !all )
    {
        DisplayInfoMessage( aFrame, _( "The board has no unrouted connections." ) );
        return;
    }

    std::vector<std::string> sel = selectedNets( aFrame );
    const int                selCount = sel.empty() ? 0 : unrouted( board, &sel );
    std::unique_ptr<AR::MDoc> doc = AR::ReadModel( board );

    DIALOG_AUTOROUTE dlg( aFrame, *doc, all, sel, selCount );

    if( dlg.ShowModal() != wxID_OK )
        return;

    AR::RouteOptions opts = dlg.Options();

    // the currents size a supply's tracks whether or not pours are asked for (Router::ownWidth)
    AR::AddConstraintCurrents( board, opts.pours );

    DIALOG_AUTOROUTE_PROGRESS run( aFrame, std::move( doc ), opts );
    run.ShowModal();

    if( !run.Error().empty() )
    {
        DisplayError( aFrame, u8( "Autoroute failed: " + run.Error() ) );
        return;
    }

    if( run.Cancelled() )
    {
        aFrame->SetStatusText( _( "Autoroute cancelled — nothing was changed" ) );
        return;
    }

    const AR::RouteResult& res = run.Result();
    auto                   nm = []( double aMm ) { return KiROUND( aMm * 1e6 ); };

    if( !res.items.empty() )
    {
        BOARD_COMMIT commit( aFrame );

        for( const AR::RouteItem& it : res.items )
        {
            NETINFO_ITEM* net = board->FindNet( wxString::FromUTF8( it.net ) );

            if( it.via )
            {
                PCB_VIA* via = new PCB_VIA( board );
                via->SetPosition( VECTOR2I( nm( it.x1 ), nm( it.y1 ) ) );
                PCB_LAYER_ID top = F_Cu, bottom = B_Cu;

                if( it.span.size() == 2 )
                {
                    int a = board->GetLayerID( wxString::FromUTF8( it.span[0] ) ),
                        b = board->GetLayerID( wxString::FromUTF8( it.span[1] ) );

                    if( a >= 0 && b >= 0 )
                    {
                        top = ToLAYER_ID( a );
                        bottom = ToLAYER_ID( b );
                    }
                }

                via->SetViaType( top == F_Cu && bottom == B_Cu ? VIATYPE::THROUGH : VIATYPE::BLIND );
                via->SetLayerPair( top, bottom );
                via->SetWidth( PADSTACK::ALL_LAYERS, nm( it.size ) );
                via->SetDrill( nm( it.drill ) );

                if( net )
                    via->SetNet( net );

                commit.Add( via );
            }
            else
            {
                const int layer = board->GetLayerID( wxString::FromUTF8( it.layer ) );

                if( layer < 0 )
                    continue;

                PCB_TRACK* track = new PCB_TRACK( board );
                track->SetStart( VECTOR2I( nm( it.x1 ), nm( it.y1 ) ) );
                track->SetEnd( VECTOR2I( nm( it.x2 ), nm( it.y2 ) ) );
                track->SetWidth( nm( it.width ) );
                track->SetLayer( ToLAYER_ID( layer ) );

                if( net )
                    track->SetNet( net );

                commit.Add( track );
            }
        }

        // the pours the run planned (ar_pours.cpp): one zone per outline and layer, filled below
        for( const AR::PlannedPour& p : res.pours )
        {
            const int layer = board->GetLayerID( wxString::FromUTF8( p.layer ) );

            if( layer < 0 || p.polygons.empty() )
                continue;

            ZONE* zone = new ZONE( board );
            zone->SetLayer( ToLAYER_ID( layer ) );

            if( NETINFO_ITEM* net = board->FindNet( wxString::FromUTF8( p.net ) ) )
                zone->SetNet( net );

            SHAPE_POLY_SET poly;
            poly.NewOutline();

            for( const AR::Pt& v : p.polygons[0] )
                poly.Append( nm( v[0] ), nm( v[1] ) );

            for( size_t h = 1; h < p.polygons.size(); h++ )
            {
                poly.NewHole();

                for( const AR::Pt& v : p.polygons[h] )
                    poly.Append( nm( v[0] ), nm( v[1] ), 0, (int) h - 1 );
            }

            zone->SetOutline( new SHAPE_POLY_SET( poly ) );
            zone->SetLocalClearance( nm( p.clearance ) );
            zone->SetMinThickness( nm( p.minThickness ) );
            zone->SetThermalReliefGap( nm( p.thermalGap ) );
            zone->SetThermalReliefSpokeWidth( nm( p.spokeWidth ) );
            zone->SetPadConnection( p.padConnection == 2 ? ZONE_CONNECTION::FULL : p.padConnection == 3 ? ZONE_CONNECTION::THT_THERMAL
                                    : p.padConnection == 0 ? ZONE_CONNECTION::NONE : ZONE_CONNECTION::THERMAL );
            zone->SetAssignedPriority( p.priority );
            zone->SetIsFilled( false );
            commit.Add( zone );
        }

        commit.Push( _( "Autoroute" ) );

        if( !res.pours.empty() )
            aFrame->GetToolManager()->RunAction( PCB_ACTIONS::zoneFillAll );
    }

    aFrame->SetStatusText( u8( summaryText( res ) ) );

    // router/ui.ts report(): what is left, when something is
    if( res.failed.empty() && !res.zoneEnds && !res.zoneCovered && res.pourNets.empty() )
        return;

    std::string text = std::to_string( res.routed ) + " of " + plural( res.total, "connection" ) + " routed with "
                       + plural( res.segments, "track segment" ) + " and " + plural( res.vias, "via" ) + " ("
                       + fixed( res.length, 1 ) + " mm) in " + fixed( res.ms / 1000, 1 ) + " s. Undo takes the whole run back.";

    if( res.zoneEnds || res.zoneCovered )
        text += "\n\n" + plural( res.zoneEnds + res.zoneCovered, "connection" ) + " rely on a copper zone of their net ("
                + std::to_string( res.zoneEnds ) + " reach it through a new via). Refill the zones (Edit > Fill All "
                "Zones, B) to complete them.";

    if( !res.pourNets.empty() )
    {
        text += "\n\nPours (" + plural( res.pours.size(), "zone" ) + ", filled):\n";

        for( const AR::PourNetReport& r : res.pourNets )
        {
            std::string layers;

            for( const std::string& l : r.layers )
                layers += ( layers.empty() ? "" : ", " ) + l;

            text += "  " + r.net + ": " + ( layers.empty() ? std::string( "not poured" ) : layers );

            if( r.role == "power" )
            {
                text += " — " + fixed( r.current, 2 ) + " A (" + r.source + "), " + fixed( r.width, 2 ) + " mm wide";

                if( r.viasWanted )
                    text += ", " + std::to_string( r.viasPlaced ) + " of " + std::to_string( r.viasWanted ) + " array vias";
            }

            if( r.stitchVias )
                text += ", " + plural( r.stitchVias, "stitching via" );

            text += "\n";

            for( const std::string& n : r.notes )
                text += "      " + n + "\n";
        }
    }

    if( !res.failed.empty() )
    {
        text += "\n\n" + plural( res.failed.size(), "connection" )
                + " could not be routed within the design rules and are still shown in the ratsnest:\n";
        size_t n = 0;

        for( const AR::Failed& f : res.failed )
        {
            if( n++ == 40 )
            {
                text += "  ... and " + std::to_string( res.failed.size() - 40 ) + " more\n";
                break;
            }

            text += "  " + f.net + "  (" + fixed( f.a[0], 2 ) + ", " + fixed( f.a[1], 2 ) + ") → (" + fixed( f.b[0], 2 )
                    + ", " + fixed( f.b[1], 2 ) + ")\n";
        }
    }

    DisplayInfoMessage( aFrame, _( "Autoroute finished" ), u8( text ) );
}

} // namespace ANALYSIS
