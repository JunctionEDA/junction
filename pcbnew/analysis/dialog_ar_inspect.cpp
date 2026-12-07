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

#include "dialog_ar_inspect.h"

#include <algorithm>

#include <bitmap_base.h>
#include <board.h>
#include <footprint.h>
#include <gal/graphics_abstraction_layer.h>
#include <layer_ids.h>
#include <netinfo.h>
#include <pcb_draw_panel_gal.h>
#include <pcb_edit_frame.h>
#include <tool/actions.h>
#include <tool/tool_manager.h>
#include <tools/pcb_actions.h>
#include <view/view.h>
#include <wx/button.h>
#include <wx/clipbrd.h>
#include <wx/filedlg.h>
#include <wx/filename.h>
#include <wx/listbox.h>
#include <wx/mstream.h>
#include <wx/process.h>
#include <wx/settings.h>
#include <wx/sizer.h>
#include <wx/slider.h>
#include <wx/stattext.h>
#include <wx/textctrl.h>
#include <wx/utils.h>

DIALOG_AR_INSPECT* DIALOG_AR_INSPECT::s_open = nullptr;

namespace
{
wxString u8( const std::string& s ) { return wxString::FromUTF8( s ); }
std::string s8( const wxString& s ) { return std::string( s.ToUTF8() ); }

std::string lower( std::string s )
{
    for( char& c : s )
        c = (char) std::tolower( (unsigned char) c );

    return s;
}

bool startsWith( const std::string& s, const std::string& p ) { return s.compare( 0, p.size(), p ) == 0; }

/// ffmpeg on the PATH, or where Homebrew and the usual installers put it (an app started from the Dock or the
/// Start menu does not get the shell's PATH).
wxString findFfmpeg()
{
    wxPathList paths;
    paths.AddEnvList( wxS( "PATH" ) );
#if defined( __WXMAC__ )
    paths.Add( wxS( "/opt/homebrew/bin" ) );
    paths.Add( wxS( "/usr/local/bin" ) );
    paths.Add( wxS( "/opt/local/bin" ) );
#elif defined( __WXMSW__ )
    paths.Add( wxS( "C:\\ffmpeg\\bin" ) );
    paths.Add( wxS( "C:\\Program Files\\ffmpeg\\bin" ) );
#else
    paths.Add( wxS( "/usr/bin" ) );
    paths.Add( wxS( "/usr/local/bin" ) );
#endif

#if defined( __WXMSW__ )
    return paths.FindAbsoluteValidPath( wxS( "ffmpeg.exe" ) );
#else
    return paths.FindAbsoluteValidPath( wxS( "ffmpeg" ) );
#endif
}

} // namespace


namespace ANALYSIS
{

std::vector<AR_MATCH> ArMatches( const BOARD* aBoard, const std::string& aText, size_t aLimit )
{
    std::string q = aText;

    while( !q.empty() && std::isspace( (unsigned char) q.back() ) )
        q.pop_back();

    while( !q.empty() && std::isspace( (unsigned char) q.front() ) )
        q.erase( q.begin() );

    q = lower( q );
    std::vector<std::pair<int, AR_MATCH>> out;

    if( q.empty() || !aBoard )
        return {};

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::string ref = lower( s8( fp->GetReference() ) ), val = lower( s8( fp->GetValue() ) );
        int         score = ref == q ? 0 : startsWith( ref, q ) ? 1 : val.find( q ) != std::string::npos ? 3 : -1;

        if( score < 0 )
            continue;

        AR_MATCH m;
        m.part = true;
        m.label = s8( fp->GetReference().IsEmpty() ? wxString( wxS( "?" ) ) : fp->GetReference() ) + "  "
                  + s8( fp->GetValue() );
        m.id = s8( fp->m_Uuid.AsString() );
        m.x = fp->GetPosition().x / 1e6;
        m.y = fp->GetPosition().y / 1e6;
        out.push_back( { score, m } );
    }

    for( const NETINFO_ITEM* net : aBoard->GetNetInfo() )
    {
        std::string n = s8( net->GetNetname() );

        if( n.empty() )
            continue;

        std::string l = lower( n );

        if( !l.empty() && l[0] == '/' )
            l.erase( 0, 1 );

        int score = l == q ? 0 : startsWith( l, q ) ? 2 : l.find( q ) != std::string::npos ? 4 : -1;

        if( score < 0 )
            continue;

        AR_MATCH m;
        m.part = false;
        m.label = "net " + n;
        m.net = n;
        m.netCode = net->GetNetCode();
        out.push_back( { score, m } );
    }

    std::stable_sort( out.begin(), out.end(),
                      []( const auto& a, const auto& b )
                      {
                          if( a.first != b.first )
                              return a.first < b.first;

                          return lower( a.second.label ) < lower( b.second.label );
                      } );

    std::vector<AR_MATCH> res;

    for( size_t i = 0; i < out.size() && i < aLimit; i++ )
        res.push_back( out[i].second );

    return res;
}


bool TakeLastJpeg( std::string& aBuf, std::string& aJpeg )
{
    // the last end-of-image marker, and the start-of-image before it
    size_t eoi = std::string::npos;

    for( size_t i = aBuf.size(); i >= 2; i-- )
    {
        if( (unsigned char) aBuf[i - 2] == 0xFF && (unsigned char) aBuf[i - 1] == 0xD9 )
        {
            eoi = i;
            break;
        }
    }

    if( eoi == std::string::npos )
    {
        // nothing whole yet; never let a broken stream grow without end
        if( aBuf.size() > ( 32u << 20 ) )
            aBuf.clear();

        return false;
    }

    size_t soi = std::string::npos;

    for( size_t i = eoi - 2; i-- > 0; )
    {
        if( (unsigned char) aBuf[i] == 0xFF && (unsigned char) aBuf[i + 1] == 0xD8
            && ( i == 0 || (unsigned char) aBuf[i - 1] == 0xD9 ) )
        {
            soi = i;
            break;
        }
    }

    if( soi == std::string::npos )
    {
        aBuf.erase( 0, eoi );
        return false;
    }

    aJpeg = aBuf.substr( soi, eoi - soi );
    aBuf.erase( 0, eoi );
    return true;
}

} // namespace ANALYSIS


// ------------------------------------------------------------------------------------------- the underlay

AR_UNDERLAY::AR_UNDERLAY() : EDA_ITEM( NOT_USED )
{
}


std::vector<int> AR_UNDERLAY::ViewGetLayers() const
{
    return { LAYER_GP_OVERLAY };
}


const BOX2I AR_UNDERLAY::ViewBBox() const
{
    BOX2I b;
    b.SetMaximum();
    return b;
}


void AR_UNDERLAY::ViewDraw( int aLayer, KIGFX::VIEW* aView ) const
{
    if( !m_image || !m_image->GetOriginalImageData() || m_alpha <= 0.001 )
        return;

    KIGFX::GAL* gal = aView->GetGAL();
    VECTOR2D    screen( gal->GetScreenPixelSize() );
    VECTOR2D    a = aView->ToWorld( VECTOR2D( 0, 0 ) ), b = aView->ToWorld( screen );
    double      worldW = std::fabs( b.x - a.x ), worldH = std::fabs( b.y - a.y );

    // the bitmap's own size in world units, as GAL::DrawBitmap works it out
    double   unit = 1.0 / ( m_image->GetPPI() * gal->GetWorldUnitLength() );
    VECTOR2I px = m_image->GetSizePixels();
    double   imgW = px.x * unit, imgH = px.y * unit;

    if( imgW <= 0 || imgH <= 0 )
        return;

    // cover the screen, as the web's object-fit: cover; the picture never mirrors with a flipped view
    double s = std::max( worldW / imgW, worldH / imgH );

    gal->Save();
    gal->Translate( ( a + b ) / 2 );
    gal->Scale( VECTOR2D( aView->IsMirroredX() ? -s : s, s ) );
    gal->DrawBitmap( *m_image, m_alpha );
    gal->Restore();
}


// ------------------------------------------------------------------------------------------- the dialog

void DIALOG_AR_INSPECT::Toggle( PCB_EDIT_FRAME* aFrame )
{
    if( s_open )
    {
        s_open->finish();
        return;
    }

    s_open = new DIALOG_AR_INSPECT( aFrame );
    s_open->Show( true );
}


DIALOG_AR_INSPECT::~DIALOG_AR_INSPECT()
{
    if( s_open == this )
        s_open = nullptr;
}


DIALOG_AR_INSPECT::DIALOG_AR_INSPECT( PCB_EDIT_FRAME* aFrame ) :
        DIALOG_SHIM( aFrame, wxID_ANY, _( "AR Inspect" ), wxDefaultPosition, wxDefaultSize,
                     wxDEFAULT_DIALOG_STYLE | wxRESIZE_BORDER | wxFRAME_FLOAT_ON_PARENT ),
        m_frame( aFrame ),
        m_underlay( std::make_unique<AR_UNDERLAY>() )
{
    wxBoxSizer*   outer = new wxBoxSizer( wxVERTICAL );
    wxStaticText* intro = new wxStaticText( this, wxID_ANY,
                                            _( "Pan and zoom until the drawing sits on the real board." ) );
    intro->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    intro->Wrap( FromDIP( 280 ) );
    outer->Add( intro, 0, wxEXPAND | wxALL, 8 );

    wxBoxSizer* src = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   photo = new wxButton( this, wxID_ANY, _( "Photo..." ) );
    wxButton*   paste = new wxButton( this, wxID_ANY, _( "Paste" ) );
    m_camera = new wxButton( this, wxID_ANY, _( "Camera" ) );
    src->Add( photo, 0, wxRIGHT, 4 );
    src->Add( paste, 0, wxRIGHT, 4 );
    src->Add( m_camera, 0 );
    outer->Add( src, 0, wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    m_note = new wxStaticText( this, wxID_ANY, _( "Take a photo of the board from straight above, or use the camera." ) );
    m_note->SetForegroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_GRAYTEXT ) );
    m_note->Wrap( FromDIP( 280 ) );
    outer->Add( m_note, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    m_search = new wxTextCtrl( this, wxID_ANY, wxEmptyString, wxDefaultPosition, FromDIP( wxSize( 280, -1 ) ) );
    m_search->SetHint( _( "Part or net (U3, GND)" ) );
    outer->Add( m_search, 0, wxEXPAND | wxLEFT | wxRIGHT, 8 );
    m_hits = new wxListBox( this, wxID_ANY, wxDefaultPosition, FromDIP( wxSize( 280, 140 ) ) );
    outer->Add( m_hits, 1, wxEXPAND | wxALL, 8 );

    wxBoxSizer* op = new wxBoxSizer( wxHORIZONTAL );
    op->Add( new wxStaticText( this, wxID_ANY, _( "Opacity" ) ), 0, wxALIGN_CENTER_VERTICAL | wxRIGHT, 6 );
    m_opacity = new wxSlider( this, wxID_ANY, 60, 10, 100 );
    op->Add( m_opacity, 1, wxALIGN_CENTER_VERTICAL );
    outer->Add( op, 0, wxEXPAND | wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    wxBoxSizer* btns = new wxBoxSizer( wxHORIZONTAL );
    wxButton*   flip = new wxButton( this, wxID_ANY, _( "Flip" ) );
    m_freeze = new wxButton( this, wxID_ANY, _( "Freeze" ) );
    wxButton* clear = new wxButton( this, wxID_ANY, _( "Clear" ) );
    wxButton* exitBtn = new wxButton( this, wxID_CANCEL, _( "Exit" ) );

    for( wxButton* b : { flip, m_freeze, clear, exitBtn } )
        btns->Add( b, 0, wxRIGHT, 4 );

    outer->Add( btns, 0, wxLEFT | wxRIGHT | wxBOTTOM, 8 );

    photo->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { openPhoto(); } );
    paste->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { pastePhoto(); } );
    m_camera->Bind( wxEVT_BUTTON,
                    [this]( wxCommandEvent& )
                    {
                        if( m_proc )
                            stopCamera();
                        else
                            startCamera();
                    } );
    m_freeze->Bind( wxEVT_BUTTON,
                    [this]( wxCommandEvent& )
                    {
                        m_frozen = !m_frozen;
                        updateButtons();
                    } );
    flip->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { m_frame->GetToolManager()->RunAction( PCB_ACTIONS::flipBoard ); } );
    clear->Bind( wxEVT_BUTTON,
                 [this]( wxCommandEvent& )
                 {
                     m_search->ChangeValue( wxEmptyString );
                     m_hits->Clear();
                     m_matches.clear();
                     m_frame->GetToolManager()->RunAction( ACTIONS::selectionClear );
                     m_frame->GetToolManager()->RunAction( PCB_ACTIONS::clearHighlight );
                 } );
    exitBtn->Bind( wxEVT_BUTTON, [this]( wxCommandEvent& ) { finish(); } );
    Bind( wxEVT_CLOSE_WINDOW, [this]( wxCloseEvent& ) { finish(); } );
    m_search->Bind( wxEVT_TEXT, [this]( wxCommandEvent& ) { search(); } );
    m_hits->Bind( wxEVT_LISTBOX, [this]( wxCommandEvent& aEvent ) { pick( aEvent.GetSelection() ); } );
    m_opacity->Bind( wxEVT_SLIDER,
                     [this]( wxCommandEvent& )
                     {
                         m_underlay->m_alpha = 1.0 - m_opacity->GetValue() / 100.0;
                         refreshUnderlay();
                     } );
    m_timer.Bind( wxEVT_TIMER, [this]( wxTimerEvent& ) { pollCamera(); } );
    Bind( wxEVT_END_PROCESS,
                  [this]( wxProcessEvent& aEvent )
                  {
                      // the camera went away (another app took it, permission was refused)
                      bool wasOurs = m_proc != nullptr && aEvent.GetPid() == m_pid;

                      if( wasOurs )
                      {
                          delete m_proc;
                          m_proc = nullptr;
                          m_pid = 0;
                          m_timer.Stop();
                          m_note->SetLabel( _( "The camera stopped. Check that no other app is using it and that "
                                               "Junction may use the camera." ) );
                          m_note->Wrap( FromDIP( 280 ) );
                          updateButtons();
                      }
                  } );

    // the board over the picture: no grid, as the web's
    m_gridWas = m_frame->IsGridVisible();
    m_frame->SetGridVisibility( false );
    m_underlay->m_alpha = 1.0 - m_opacity->GetValue() / 100.0;
    m_frame->GetCanvas()->GetView()->Add( m_underlay.get() );

    updateButtons();
    SetSizerAndFit( outer );

    // in the canvas's top right corner, as the web's panel
    wxRect canvas = m_frame->GetCanvas()->GetScreenRect();
    SetPosition( wxPoint( canvas.GetRight() - GetSize().x - FromDIP( 8 ), canvas.GetTop() + FromDIP( 8 ) ) );
}


void DIALOG_AR_INSPECT::finish()
{
    stopCamera();
    m_timer.Stop();

    if( m_frame->GetCanvas() && m_frame->GetCanvas()->GetView() )
        m_frame->GetCanvas()->GetView()->Remove( m_underlay.get() );

    m_frame->SetGridVisibility( m_gridWas );
    m_frame->GetToolManager()->RunAction( PCB_ACTIONS::clearHighlight );
    m_frame->GetCanvas()->Refresh();
    s_open = nullptr;
    Destroy();
}


void DIALOG_AR_INSPECT::updateButtons()
{
    m_camera->SetLabel( m_proc ? _( "Stop Camera" ) : _( "Camera" ) );
    m_freeze->SetLabel( m_frozen ? _( "Live" ) : _( "Freeze" ) );
    m_freeze->Enable( m_proc != nullptr );
}


void DIALOG_AR_INSPECT::refreshUnderlay()
{
    // GAL draws a bitmap straight into the bound buffer, so an overlay-only redraw drops it; a
    // full redraw (as after a zoom) composes it again
    KIGFX::VIEW* view = m_frame->GetCanvas()->GetView();
    view->Update( m_underlay.get() );
    view->MarkTargetDirty( KIGFX::TARGET_NONCACHED );
    view->MarkTargetDirty( KIGFX::TARGET_OVERLAY );
    m_frame->GetCanvas()->ForceRefresh();
}


void DIALOG_AR_INSPECT::setImage( const wxImage& aImage )
{
    auto bmp = std::make_shared<BITMAP_BASE>();

    if( !bmp->SetImage( aImage ) )
        return;

    // a new image is a new texture: the old one leaves the GPU's cache in time
    m_underlay->m_image = bmp;
    refreshUnderlay();
}


void DIALOG_AR_INSPECT::openPhoto()
{
    wxFileDialog dlg( this, _( "Photo of the Board" ), wxEmptyString, wxEmptyString,
                      _( "Images" ) + wxS( " (*.jpg;*.jpeg;*.png;*.bmp;*.tif;*.tiff)|*.jpg;*.jpeg;*.png;*.bmp;*.tif;*.tiff;"
                                           "*.JPG;*.JPEG;*.PNG" ),
                      wxFD_OPEN | wxFD_FILE_MUST_EXIST );

    if( dlg.ShowModal() != wxID_OK )
        return;

    wxImage img;

    if( !img.LoadFile( dlg.GetPath() ) )
    {
        m_note->SetLabel( _( "That file could not be read as an image." ) );
        return;
    }

    stopCamera();
    setImage( img );
    m_note->SetLabel( wxFileName( dlg.GetPath() ).GetFullName() );
    m_note->Wrap( FromDIP( 280 ) );
}


void DIALOG_AR_INSPECT::pastePhoto()
{
    wxImage img;

    if( wxTheClipboard->Open() )
    {
        if( wxTheClipboard->IsSupported( wxDF_BITMAP ) )
        {
            wxBitmapDataObject data;

            if( wxTheClipboard->GetData( data ) )
                img = data.GetBitmap().ConvertToImage();
        }

        wxTheClipboard->Close();
    }

    if( !img.IsOk() )
    {
        m_note->SetLabel( _( "The clipboard holds no picture." ) );
        return;
    }

    stopCamera();
    setImage( img );
    m_note->SetLabel( _( "Picture from the clipboard." ) );
}


void DIALOG_AR_INSPECT::startCamera()
{
    wxString ffmpeg = findFfmpeg();

    if( ffmpeg.IsEmpty() )
    {
        m_note->SetLabel( _( "The camera is read through ffmpeg, which is not installed (macOS: brew install ffmpeg; "
                             "Linux: your package manager; Windows: ffmpeg.org). A photo works without it." ) );
        m_note->Wrap( FromDIP( 280 ) );
        Fit();
        return;
    }

    std::vector<wxString> args = { ffmpeg, wxS( "-hide_banner" ), wxS( "-loglevel" ), wxS( "error" ) };

#if defined( __WXMAC__ )
    args.insert( args.end(), { wxS( "-f" ), wxS( "avfoundation" ), wxS( "-framerate" ), wxS( "30" ), wxS( "-i" ),
                               wxS( "0:none" ) } );
#elif defined( __WXMSW__ )
    // DirectShow names its cameras: take the first video device ffmpeg lists
    wxArrayString out, err;
    wxExecute( wxString::Format( wxS( "\"%s\" -hide_banner -list_devices true -f dshow -i dummy" ), ffmpeg ), out, err,
               wxEXEC_SYNC | wxEXEC_HIDE_CONSOLE );
    wxString device;

    for( const wxString& l : err )
    {
        int q0 = l.Find( '"' );
        int q1 = l.Find( '"', true );

        if( q0 != wxNOT_FOUND && q1 > q0 && l.Contains( wxS( "(video)" ) ) )
        {
            device = l.Mid( q0 + 1, q1 - q0 - 1 );
            break;
        }
    }

    if( device.IsEmpty() )
    {
        m_note->SetLabel( _( "No camera was found." ) );
        return;
    }

    args.insert( args.end(), { wxS( "-f" ), wxS( "dshow" ), wxS( "-i" ), wxS( "video=" ) + device } );
#else
    args.insert( args.end(), { wxS( "-f" ), wxS( "v4l2" ), wxS( "-i" ), wxS( "/dev/video0" ) } );
#endif

    args.insert( args.end(), { wxS( "-vf" ), wxS( "fps=10,scale='min(1600,iw)':-2" ), wxS( "-f" ), wxS( "image2pipe" ),
                               wxS( "-vcodec" ), wxS( "mjpeg" ), wxS( "-q:v" ), wxS( "5" ), wxS( "-" ) } );

    std::vector<const wchar_t*> argv;

    for( const wxString& a : args )
        argv.push_back( a.wc_str() );

    argv.push_back( nullptr );

    m_proc = new wxProcess( this );
    m_proc->Redirect();
    m_pid = wxExecute( argv.data(), wxEXEC_ASYNC | wxEXEC_HIDE_CONSOLE, m_proc );

    if( m_pid <= 0 )
    {
        delete m_proc;
        m_proc = nullptr;
        m_pid = 0;
        m_note->SetLabel( _( "The camera could not be started." ) );
        return;
    }

    m_stream.clear();
    m_frozen = false;
    m_note->SetLabel( _( "Live camera." ) );
    m_timer.Start( 50 );
    updateButtons();
}


void DIALOG_AR_INSPECT::stopCamera()
{
    m_timer.Stop();

    if( m_proc )
    {
        wxProcess* p = m_proc;
        long       pid = m_pid;
        m_proc = nullptr;
        m_pid = 0;
        p->Detach();   // it deletes itself when the process ends
        wxProcess::Kill( pid, wxSIGTERM, wxKILL_CHILDREN );
    }

    m_frozen = false;

    if( m_camera )
        updateButtons();
}


void DIALOG_AR_INSPECT::pollCamera()
{
    if( !m_proc )
        return;

    wxInputStream* in = m_proc->GetInputStream();
    char           buf[65536];

    while( in && in->CanRead() )
    {
        in->Read( buf, sizeof( buf ) );
        size_t n = in->LastRead();

        if( !n )
            break;

        m_stream.append( buf, n );
    }

    // drain its messages so the pipe never fills
    if( wxInputStream* err = m_proc->GetErrorStream() )
    {
        while( err->CanRead() )
        {
            err->Read( buf, sizeof( buf ) );

            if( !err->LastRead() )
                break;
        }
    }

    std::string jpeg;

    if( !ANALYSIS::TakeLastJpeg( m_stream, jpeg ) || m_frozen )
        return;

    wxMemoryInputStream ms( jpeg.data(), jpeg.size() );
    wxImage             img;

    if( img.LoadFile( ms, wxBITMAP_TYPE_JPEG ) )
        setImage( img );
}


void DIALOG_AR_INSPECT::search()
{
    m_matches = ANALYSIS::ArMatches( m_frame->GetBoard(), s8( m_search->GetValue() ) );
    m_hits->Clear();

    for( const ANALYSIS::AR_MATCH& m : m_matches )
        m_hits->Append( u8( m.label ) );
}


void DIALOG_AR_INSPECT::pick( int aIndex )
{
    if( aIndex < 0 || aIndex >= (int) m_matches.size() )
        return;

    const ANALYSIS::AR_MATCH& m = m_matches[aIndex];
    TOOL_MANAGER*             tm = m_frame->GetToolManager();

    if( m.part )
    {
        EDA_ITEMS items;

        if( BOARD_ITEM* it = m_frame->GetBoard()->ResolveItem( KIID( m.id ), true ) )
            items.push_back( it );

        tm->RunAction( PCB_ACTIONS::clearHighlight );
        tm->RunAction( ACTIONS::selectionClear );

        if( !items.empty() )
            tm->RunAction<EDA_ITEMS*>( ACTIONS::selectItems, &items );

        m_frame->FocusOnLocation( VECTOR2I( pcbIUScale.mmToIU( m.x ), pcbIUScale.mmToIU( m.y ) ) );
    }
    else
    {
        tm->RunAction( ACTIONS::selectionClear );
        tm->RunAction<int>( PCB_ACTIONS::highlightNet, m.netCode );
    }

    m_frame->GetCanvas()->Refresh();
}
