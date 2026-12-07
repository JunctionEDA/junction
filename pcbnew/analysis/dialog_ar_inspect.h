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

/**
 * @file dialog_ar_inspect.h
 * Inspect > AR Inspect: the board drawn over a photo or the live camera of the real board, for bring-up and rework
 * at the bench (the web editor's editor/pcbdialogs/ar-inspect.ts).  The picture stays fixed on the screen while the
 * person pans and zooms until the drawing sits on the real board, flips it to see the bottom, and finds a part or a
 * net, which is highlighted and centred.  The picture is a photo file, one pasted from the clipboard, or the camera
 * through ffmpeg (avfoundation on macOS, Video4Linux on Linux, DirectShow on Windows); Freeze holds a camera frame.
 */

#ifndef DIALOG_AR_INSPECT_H
#define DIALOG_AR_INSPECT_H

#include <memory>
#include <string>
#include <vector>

#include <dialog_shim.h>
#include <eda_item.h>
#include <wx/timer.h>

class BITMAP_BASE;
class BOARD;
class PCB_EDIT_FRAME;
class wxButton;
class wxListBox;
class wxProcess;
class wxSlider;
class wxStaticText;
class wxTextCtrl;


namespace ANALYSIS
{

struct AR_MATCH
{
    bool        part = true;
    std::string label, id, net;
    int         netCode = 0;
    double      x = 0, y = 0;
};

/// Parts and nets matching a search (exact reference first, then reference / value / net prefixes): ar-inspect.ts
/// arMatches.
std::vector<AR_MATCH> ArMatches( const BOARD* aBoard, const std::string& aText, size_t aLimit = 12 );

/// The camera frames of an MJPEG stream: the last whole JPEG in aBuf, and aBuf trimmed to what follows it.
bool TakeLastJpeg( std::string& aBuf, std::string& aJpeg );

} // namespace ANALYSIS


/// The picture under the board: drawn on the overlay, fixed to the screen, at 1 - the board's opacity.
class AR_UNDERLAY : public EDA_ITEM
{
public:
    AR_UNDERLAY();

    std::vector<int> ViewGetLayers() const override;
    const BOX2I      ViewBBox() const override;
    void             ViewDraw( int aLayer, KIGFX::VIEW* aView ) const override;
    wxString         GetClass() const override { return wxS( "AR_UNDERLAY" ); }

#if defined( DEBUG )
    void Show( int, std::ostream& ) const override {}
#endif

    std::shared_ptr<BITMAP_BASE> m_image;
    double                       m_alpha = 0.4;
};


class DIALOG_AR_INSPECT : public DIALOG_SHIM
{
public:
    /// Inspect > AR Inspect: open it, or close it when it is open.
    static void Toggle( PCB_EDIT_FRAME* aFrame );
    static bool IsOpen() { return s_open != nullptr; }

    ~DIALOG_AR_INSPECT() override;

private:
    DIALOG_AR_INSPECT( PCB_EDIT_FRAME* aFrame );

    void setImage( const wxImage& aImage );
    void refreshUnderlay();
    void openPhoto();
    void pastePhoto();
    void startCamera();
    void stopCamera();
    void pollCamera();
    void search();
    void pick( int aIndex );
    void finish();
    void updateButtons();

    PCB_EDIT_FRAME*                  m_frame;
    std::unique_ptr<AR_UNDERLAY>     m_underlay;
    wxTextCtrl*                      m_search;
    wxListBox*                       m_hits;
    wxSlider*                        m_opacity;
    wxButton*                        m_camera;
    wxButton*                        m_freeze;
    wxStaticText*                    m_note;
    std::vector<ANALYSIS::AR_MATCH>  m_matches;
    bool                             m_gridWas = true;

    wxProcess*                       m_proc = nullptr;
    long                             m_pid = 0;
    std::string                      m_stream;
    bool                             m_frozen = false;
    wxTimer                          m_timer;

    static DIALOG_AR_INSPECT*        s_open;
};

#endif
