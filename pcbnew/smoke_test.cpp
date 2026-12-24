/*
 * This program source code file is part of Junction, a KiCad fork.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 */

/**
 * @file smoke_test.cpp
 *
 * The board editor's smoke test, run by the launch tests on every platform (.github/workflows/launch-tests.yml):
 * with JX_SMOKE_TEST=<log file> set, `pcbnew board.kicad_pcb` opens the board, opens Board Setup, shows every page,
 * presses OK, fills the zones and closes without saving.  Each step is written to the log; an error that escapes a
 * handler is caught by the crash log (common/crash_log.cpp), which leaves a report the test fails on.  Run it on a
 * copy: OK applies the settings to the board in memory.
 */

#include <pcb_edit_frame.h>
#include <board.h>
#include <crash_log.h>
#include <dialogs/dialog_board_setup.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <widgets/wx_treebook.h>

#include <wx/app.h>
#include <wx/ffile.h>
#include <wx/toplevel.h>
#include <wx/timer.h>
#include <wx/utils.h>

#include <cstdlib>
#include <memory>


namespace
{

void smokeLog( const wxString& aLine )
{
    wxString path;

    if( !wxGetEnv( wxS( "JX_SMOKE_TEST" ), &path ) || path.IsEmpty() )
        return;

    wxFFile f( path, wxS( "a" ) );

    if( f.IsOpened() )
        f.Write( aLine + wxS( "\n" ) );
}


/// Walks the open Board Setup dialog one page per tick, then presses OK.
class BOARD_SETUP_WALKER : public wxTimer
{
public:
    BOARD_SETUP_WALKER( PCB_EDIT_FRAME* aFrame ) : m_frame( aFrame ) {}

    void Notify() override
    {
        DIALOG_BOARD_SETUP* dlg = m_frame->GetBoardSetupDialog();

        if( !dlg || !dlg->IsShown() )
        {
            if( m_seen )
            {
                Stop();   // closed
                return;
            }

            if( ++m_waited > 100 )
            {
                smokeLog( wxS( "FAIL board setup did not open" ) );
                Stop();
            }

            return;
        }

        m_seen = true;
        WX_TREEBOOK* book = dlg->GetTreebook();

        if( m_page < (int) book->GetPageCount() )
        {
            try
            {
                book->SetSelection( m_page );
                smokeLog( wxString::Format( wxS( "page %d %s" ), m_page, book->GetPageText( m_page ) ) );
            }
            catch( ... )
            {
                smokeLog( wxS( "FAIL page " ) + book->GetPageText( m_page ) + wxS( ": " )
                          + CRASH_LOG::Describe( std::current_exception() ) );
                CRASH_LOG::RecordException( std::current_exception(), wxS( "smoke test: Board Setup page" ) );
            }

            m_page++;
            return;
        }

        if( !m_pressedOk )
        {
            // as OK does: the pages write their settings back (EndQuasiModal validates first), then it ends
            m_pressedOk = true;
            smokeLog( wxS( "board setup OK" ) );

            // a click on OK, queued as the button would queue it, so the dialog ends from its own loop
            if( wxWindow* ok = dlg->FindWindow( wxID_OK ) )
            {
                wxCommandEvent click( wxEVT_BUTTON, wxID_OK );
                click.SetEventObject( ok );
                ok->GetEventHandler()->AddPendingEvent( click );
                return;   // the next tick sees it closed, or still open
            }

            dlg->EndQuasiModal( wxID_OK );

            if( !dlg->IsShown() )
            {
                Stop();
                return;
            }
        }

        // still open: a page refused its values; close it anyway
        Stop();
        smokeLog( wxS( "FAIL board setup stayed open after OK" ) );
        dlg->EndQuasiModal( wxID_CANCEL );
    }

private:
    PCB_EDIT_FRAME* m_frame;
    int             m_page = 0;
    int             m_waited = 0;
    bool            m_pressedOk = false;
    bool            m_seen = false;
};

} // namespace


void PCB_EDIT_FRAME::RunSmokeTest()
{
    smokeLog( wxS( "opened " ) + GetBoard()->GetFileName() );

    auto walker = std::make_shared<BOARD_SETUP_WALKER>( this );
    walker->Start( 300 );

    // Board Setup runs its own event loop, in which the walker ticks
    ShowBoardSetupDialog();
    walker->Stop();
    smokeLog( wxS( "board setup closed" ) );

    try
    {
        m_toolManager->RunAction( PCB_ACTIONS::zoneFillAll );
        smokeLog( wxS( "zones filled" ) );
    }
    catch( ... )
    {
        smokeLog( wxS( "FAIL zone fill: " ) + CRASH_LOG::Describe( std::current_exception() ) );
        CRASH_LOG::RecordException( std::current_exception(), wxS( "smoke test: zone fill" ) );
    }

    CallAfter(
            [this]()
            {
                smokeLog( wxS( "done" ) );
                GetScreen()->SetContentModified( false );
                Close( true );

                // under the project manager (macOS), the whole app goes
                wxTheApp->CallAfter(
                        []()
                        {
                            for( wxWindow* w : wxTopLevelWindows )
                            {
                                if( w && !w->IsBeingDeleted() )
                                    w->Close( true );
                            }

                            // something hidden can keep the app alive on Linux and Windows: end it outright
                            wxTimer* quit = new wxTimer();
                            quit->Bind( wxEVT_TIMER, []( wxTimerEvent& ) { smokeLog( wxS( "exit forced" ) ); std::_Exit( 0 ); } );
                            quit->StartOnce( 3000 );
                        } );
            } );
}
