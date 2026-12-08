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
 * @file dialog_datasheet_part.h
 * File > New Symbol from Datasheet... (symbol editor) and File > New Footprint from Datasheet... (footprint editor):
 * read a datasheet PDF, check the pins and the package dimensions it found, and make the symbol and the footprint.
 * The reading and the building are the shared core (datasheet_part.h), the same the web editor runs as wasm.
 */

#ifndef DIALOG_DATASHEET_PART_H
#define DIALOG_DATASHEET_PART_H

#include <functional>
#include <string>
#include <vector>

#include <dialog_shim.h>
#include <kicommon.h>
#include <nlohmann/json.hpp>

class KIWAY;
class wxButton;
class wxCheckBox;
class wxChoice;
class wxGrid;
class wxGridEvent;
class wxNotebook;
class wxStaticText;
class wxTextCtrl;
class FOOTPRINT_PREVIEW_WIDGET;


struct DATASHEET_PART_HOST
{
    /// the footprint editor opened it: the footprint is what it makes, the symbol can be saved to a file beside it
    bool footprintEditor = false;
    KIWAY* kiway = nullptr;
    /// the symbol editor's symbol preview: made once, then shown the .kicad_sym text of each build
    std::function<wxWindow*( wxWindow* aParent )>                       makeSymbolPreview;
    std::function<void( wxWindow* aPreview, const std::string& aLib )> showSymbol;
};


class DIALOG_DATASHEET_PART : public DIALOG_SHIM
{
public:
    DIALOG_DATASHEET_PART( wxWindow* aParent, DATASHEET_PART_HOST aHost );

    /// The built symbol as a .kicad_sym library holding it (empty when there are no pins).
    const std::string& GetSymbolLibrary() const { return m_symbolLib; }
    const std::string& GetSymbolName() const { return m_symbolName; }
    /// The built footprint as .kicad_mod text (empty when no package was set up).
    const std::string& GetFootprint() const { return m_footprint; }
    const std::string& GetFootprintName() const { return m_footprintName; }
    /// The symbol editor's "also save the footprint in": a footprint library's nickname and folder, or empty.
    const wxString& GetFootprintLibrary() const { return m_fpLibNick; }
    const wxString& GetFootprintLibraryPath() const { return m_fpLibPath; }

    /// Read a datasheet now (the dialog opened on a file).
    bool ReadDatasheet( const wxString& aPath );

private:
    bool TransferDataFromWindow() override;

    void onBrowse( wxCommandEvent& aEvent );
    void onPackage( wxCommandEvent& aEvent );
    void onPinSet( wxCommandEvent& aEvent );
    void onWizard( wxCommandEvent& aEvent );
    void onGridChanged( wxGridEvent& aEvent );
    void onTextChanged( wxCommandEvent& aEvent );

    void fillPackages();
    void fillPins( int aSet );
    void fillWizard( const std::string& aWizard, const nlohmann::json& aValues, const nlohmann::json& aEstimated );
    void fillDims( int aPackage );
    void rebuild();
    nlohmann::json request() const;

    DATASHEET_PART_HOST m_host;
    nlohmann::json      m_info;       ///< the read answer
    nlohmann::json      m_extra;      ///< the proposal's pad names / exposed pad / sides
    bool                m_filling = false;

    wxTextCtrl*         m_file = nullptr;
    wxButton*           m_browse = nullptr;
    wxStaticText*       m_summary = nullptr;
    wxChoice*           m_package = nullptr;
    wxChoice*           m_pinSet = nullptr;
    wxTextCtrl*         m_name = nullptr;
    wxTextCtrl*         m_reference = nullptr;
    wxTextCtrl*         m_description = nullptr;
    wxChoice*           m_wizard = nullptr;
    wxTextCtrl*         m_fpName = nullptr;
    wxNotebook*         m_book = nullptr;
    wxGrid*             m_pins = nullptr;
    wxGrid*             m_values = nullptr;
    wxGrid*             m_dims = nullptr;
    wxWindow*           m_symbolPreview = nullptr;
    FOOTPRINT_PREVIEW_WIDGET* m_fpPreview = nullptr;
    wxStaticText*       m_messages = nullptr;
    wxCheckBox*         m_saveOther = nullptr;
    wxChoice*           m_fpLib = nullptr;

    std::vector<std::string>                       m_wizardIds;
    std::vector<std::pair<wxString, wxString>>     m_fpLibs;   ///< nickname, folder

    std::string m_symbolLib, m_symbolName, m_footprint, m_footprintName;
    wxString    m_fpLibNick, m_fpLibPath;
};

#endif
