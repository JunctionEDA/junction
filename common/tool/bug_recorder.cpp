/*
 * This program source code file is part of Junction, based on KiCad.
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

#include <tool/bug_recorder.h>

#include <bitmaps.h>

#include <wx/anidecod.h>
#include <wx/intl.h>
#include <wx/dcmemory.h>
#include <wx/dcscreen.h>
#include <wx/imaggif.h>
#include <wx/image.h>
#include <wx/mstream.h>
#include <wx/palette.h>
#include <wx/quantize.h>
#include <wx/toplevel.h>
#include <wx/wfstream.h>
#include <wx/window.h>
#include <wx/utils.h>


// Action names are translated where they are shown (as in actions.cpp)
#undef _
#define _( s ) s

TOOL_ACTION BUG_RECORDER_ACTIONS::recordBugReport( TOOL_ACTION_ARGS()
        .Name( "common.SuiteControl.recordBugReport" )
        .Scope( AS_GLOBAL )
        .FriendlyName( _( "Record Screen for Bug Report" ) )
        .Tooltip( _( "Record this window while you show the problem; choose it again to stop and report the bug "
                     "with the recording" ) )
        .ToolbarState( TOOLBAR_STATE::TOGGLE )
        .Icon( BITMAPS::bug ) );

#undef _
#define _( s ) wxGetTranslation( ( s ) )


BUG_RECORDER& BUG_RECORDER::Get()
{
    static BUG_RECORDER s_recorder;
    return s_recorder;
}


BUG_RECORDER::BUG_RECORDER() : m_timer( this )
{
    Bind( wxEVT_TIMER, &BUG_RECORDER::onTimer, this );
}


void BUG_RECORDER::Start( wxWindow* aWindow )
{
    if( !aWindow )
        return;

    m_window = wxGetTopLevelParent( aWindow );
    m_frames.clear();

    if( !wxImage::FindHandler( wxBITMAP_TYPE_PNG ) )
        wxImage::AddHandler( new wxPNGHandler );

    if( grab() )
        m_timer.Start( 1000 / FRAMES_PER_SECOND );
}


void BUG_RECORDER::Stop()
{
    m_timer.Stop();
    m_window = nullptr;
}


void BUG_RECORDER::onTimer( wxTimerEvent& aEvent )
{
    if( !m_window || (int) m_frames.size() >= MAX_SECONDS * FRAMES_PER_SECOND || !grab() )
        m_timer.Stop();
}


bool BUG_RECORDER::grab()
{
    // the window as it is on the screen: the GL canvas and every panel and dialog over it
    const wxRect rect = m_window->GetScreenRect();

    if( rect.width <= 0 || rect.height <= 0 )
        return false;

    wxBitmap   bmp( rect.width, rect.height, 24 );
    wxMemoryDC mem( bmp );
    wxScreenDC screen;

    if( !mem.Blit( 0, 0, rect.width, rect.height, &screen, rect.x, rect.y ) )
        return false;

    mem.SelectObject( wxNullBitmap );

    wxImage img = bmp.ConvertToImage();

    // every frame the size of the first, so a window resized mid-recording still makes one animation
    int w = rect.width, h = rect.height;

    if( !m_frames.empty() )
    {
        wxMemoryInputStream first( m_frames.front().data(), m_frames.front().size() );
        wxImage             f0( first, wxBITMAP_TYPE_PNG );
        w = f0.GetWidth();
        h = f0.GetHeight();
    }
    else if( w > MAX_WIDTH )
    {
        h = h * MAX_WIDTH / w;
        w = MAX_WIDTH;
    }

    if( img.GetWidth() != w || img.GetHeight() != h )
        img.Rescale( w, h, wxIMAGE_QUALITY_BOX_AVERAGE );

    wxMemoryOutputStream out;

    if( !img.SaveFile( out, wxBITMAP_TYPE_PNG ) )
        return false;

    std::vector<unsigned char> bytes( out.GetSize() );
    out.CopyTo( bytes.data(), bytes.size() );
    m_frames.push_back( std::move( bytes ) );
    return true;
}


bool BUG_RECORDER::SaveGif( const wxString& aPath, wxString& aError ) const
{
    if( m_frames.empty() )
    {
        aError = _( "Nothing was recorded." );
        return false;
    }

    wxImageArray images;

    for( const std::vector<unsigned char>& png : m_frames )
    {
        wxMemoryInputStream in( png.data(), png.size() );
        wxImage             img( in, wxBITMAP_TYPE_PNG );

        if( !img.IsOk() )
            continue;

        // a GIF frame holds 256 colours: each frame gets its own palette
        wxImage    quantized;
        wxPalette* palette = nullptr;

        if( !wxQuantize::Quantize( img, quantized, &palette, 256, nullptr, wxQUANTIZE_FILL_DESTINATION_IMAGE ) )
            continue;

        if( palette )
        {
            quantized.SetPalette( *palette );
            delete palette;
        }

        images.Add( quantized );
    }

    wxFileOutputStream file( aPath );

    if( !file.IsOk() )
    {
        aError = wxString::Format( _( "Cannot write '%s'." ), aPath );
        return false;
    }

    wxGIFHandler gif;

    if( !gif.SaveAnimation( images, &file, false, 1000 / FRAMES_PER_SECOND ) )
    {
        aError = _( "The recording could not be written as a GIF." );
        return false;
    }

    return true;
}
