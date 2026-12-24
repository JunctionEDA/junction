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
 * @file dialog_inspect_more.h
 * More of the web editor's Inspect and Tools entries as native dialogs, laid out as the web's:
 *   Inspect > Design Rule Sets...        the custom rules grouped into sets, each checked on its own (rule_sets)
 *   Inspect > Library Drift Report...    every footprint against its library at once
 *   Inspect > Live DRC                   the rules checked round each edit as it is made
 *   Tools > Printed Electronics...       crossings of inks on different layers and their dielectric (printed)
 */

#ifndef DIALOG_INSPECT_MORE_H
#define DIALOG_INSPECT_MORE_H

#include <memory>
#include <set>
#include <string>
#include <vector>

#include <board.h>
#include <dialog_shim.h>
#include <kiid.h>
#include <wx/timer.h>

#include "printed.h"
#include "rule_sets.h"

class PCB_EDIT_FRAME;
class HTML_WINDOW;
class wxButton;
class wxCheckBox;
class wxChoice;
class wxListCtrl;
class wxStaticText;
class wxTextCtrl;


namespace ANALYSIS
{

/// One violation of a DRC run, with the web editor's marker fields.
struct DRC_HIT
{
    std::string              code, severity, text;
    double                   x = 0, y = 0;
    std::vector<std::string> ids;
};

/**
 * Run the board's DRC with the given custom rules text in place of the rules file (nullptr: the board's own file;
 * "": no custom rules), then put the board's own rules back.  aProviders limits the tests (empty: all of them).
 * False (with aError) when the rules do not compile.
 */
bool RunDrcWithRules( PCB_EDIT_FRAME* aFrame, const std::string* aRules, const std::set<wxString>& aProviders,
                      std::vector<DRC_HIT>& aHits, wxString& aError );

/// The project's .kicad_pro as JSON (empty object without a project).
nlohmann::json ProjectJson( PCB_EDIT_FRAME* aFrame );

/// Is Inspect > Live DRC on (kept between sessions)?
bool LiveDrcOn();

} // namespace ANALYSIS


/// Tools > Printed Electronics...
class DIALOG_PRINTED_ELECTRONICS : public DIALOG_SHIM
{
public:
    DIALOG_PRINTED_ELECTRONICS( PCB_EDIT_FRAME* aFrame );

    bool TransferDataFromWindow() override;

private:
    ANALYSIS::PRINTED_SETTINGS settings() const;
    void run();
    void addPatches();

    PCB_EDIT_FRAME*                  m_frame;
    ANALYSIS::PRINTED_SETTINGS       m_was;
    wxCheckBox*                      m_on;
    wxChoice*                        m_layer;
    wxTextCtrl*                      m_margin;
    wxStaticText*                    m_summary;
    wxListCtrl*                      m_list;
    std::vector<std::string>         m_layers;
    std::vector<ANALYSIS::CROSSING>  m_found;
};


/// Inspect > Design Rule Sets...
class DIALOG_RULE_SETS : public DIALOG_SHIM
{
public:
    DIALOG_RULE_SETS( PCB_EDIT_FRAME* aFrame );

    bool TransferDataFromWindow() override;

private:
    struct CHECK
    {
        std::string                    set, kind, error;
        int                            errors = 0, warnings = 0;
        std::vector<ANALYSIS::DRC_HIT> markers;
    };

    void apply( const ANALYSIS::RULE_SET_EDIT& aEdit, const std::string& aSelect );
    void runCheck( const std::vector<std::string>* aNames );
    void draw();
    void drawSets();
    void drawResults();
    std::vector<std::string> pickedRules() const;

    PCB_EDIT_FRAME*                 m_frame;
    bool                            m_readOnly = false;
    bool                            m_dirty = false;
    std::string                     m_text;
    std::vector<ANALYSIS::RULE_SET> m_sets;
    int                             m_sel = 0;
    std::vector<CHECK>              m_results;
    std::vector<std::pair<int, int>> m_resultRows;   ///< (result, marker) per row of the results list; -1 a heading
    bool                            m_drawing = false;

    wxListCtrl*   m_setList;
    wxListCtrl*   m_ruleList;
    wxListCtrl*   m_resultList;
    wxStaticText* m_info;
    wxChoice*     m_moveTo;
    wxButton*     m_new;
    wxButton*     m_rename;
    wxButton*     m_delete;
    wxButton*     m_check;
    wxButton*     m_checkAll;
    wxButton*     m_move;
};


/// Inspect > Library Drift Report...
class DIALOG_LIBRARY_DRIFT : public DIALOG_SHIM
{
public:
    DIALOG_LIBRARY_DRIFT( PCB_EDIT_FRAME* aFrame );

    struct ROW
    {
        std::string              id, status;   ///< status: differs, library_missing, not_in_library, same
        std::vector<std::string> refs, lines;
    };

    /// The board's footprints against their libraries, one row per FPID (the web's footprintDrift).
    static std::vector<ROW> Drift( BOARD* aBoard );
    static std::string      ReportText( const std::vector<ROW>& aRows );

private:
    void draw();

    PCB_EDIT_FRAME*  m_frame;
    std::vector<ROW> m_rows;
    bool             m_all = false;
    wxStaticText*    m_summary;
    HTML_WINDOW*     m_list;
};


/**
 * Inspect > Live DRC: after each edit the design rules are checked and the violations the edit caused (those that
 * involve a changed item or lie round it) are marked at once, next to the full DRC's markers.  The checks that need
 * the whole board (unconnected items, net lengths, parity) are left to the full DRC.
 */
class LIVE_DRC : public BOARD_LISTENER, public wxEvtHandler
{
public:
    LIVE_DRC( PCB_EDIT_FRAME* aFrame );
    ~LIVE_DRC() override;

    /// Follow the frame's current board (after a load); drops the live markers of the old one.
    void Attach();
    void Detach();
    /// Toggle it; returns the new state.
    bool Toggle();
    /// Take the live markers off the board.
    void Clear();

    void OnBoardItemAdded( BOARD& aBoard, BOARD_ITEM* aItem ) override;
    void OnBoardItemsAdded( BOARD& aBoard, std::vector<BOARD_ITEM*>& aItems ) override;
    void OnBoardItemRemoved( BOARD& aBoard, BOARD_ITEM* aItem ) override;
    void OnBoardItemsRemoved( BOARD& aBoard, std::vector<BOARD_ITEM*>& aItems ) override;
    void OnBoardItemChanged( BOARD& aBoard, BOARD_ITEM* aItem ) override;
    void OnBoardItemsChanged( BOARD& aBoard, std::vector<BOARD_ITEM*>& aItems ) override;
    void OnBoardCompositeUpdate( BOARD& aBoard, std::vector<BOARD_ITEM*>& aAdded, std::vector<BOARD_ITEM*>& aRemoved,
                                 std::vector<BOARD_ITEM*>& aChanged ) override;

private:
    void note( BOARD_ITEM* aItem );
    void onTimer( wxTimerEvent& aEvent );
    void run();

    PCB_EDIT_FRAME*       m_frame;
    BOARD*                m_board = nullptr;
    wxTimer               m_timer;
    std::set<KIID>        m_pending;
    std::set<KIID>        m_live;   ///< the live markers on the board
    bool                  m_busy = false;
};

#endif
