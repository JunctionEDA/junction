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
 * @file panelize.h
 * File > Fabrication Outputs > Panelize (Altium's Embedded Board Array, EasyEDA's board combining, KiKit): one or
 * more boards repeated on a new panel board, with rails, the separation between copies (milled channels bridged by
 * tabs, the same tabs perforated by mouse bites, or V-score lines with the copies butted together), fiducials,
 * tooling holes, dimensions, and the panel's own checks.  The web editor, the MCP and the desktop dialog all call
 * this one core (kind "panelize").
 *
 * Each source board is a block of nx by ny copies; blocks stand side by side in a row or one under the other.  Every
 * copy keeps its parts and copper, its nets are renamed Board_<n>-<net> (KiKit's convention) so the copies are not
 * one net to the ratsnest and DRC, and every uuid is new.  Yin-yang turns every other copy by 180 degrees, so a
 * board with parts along one edge packs both ways.  The milled outline is drawn on Edge.Cuts as the boundary between
 * substrate and cutter: the rails' inner edge, each copy's outline, both broken where a tab bridges them, and the
 * tab's two sides across the channel.  A tab only lands on a straight, axis-aligned stretch of both outlines.
 *
 * The checks: panel size against the fab's limits, channels narrower than the router bit, copies that no tab
 * holds or that one side only holds, boards of different stackups, V-score lines that would cut through a board,
 * copper too close to a V-score line or a row of mouse bites, parts that overhang into a neighbour, rails too narrow
 * for their fiducials, and a panel without fiducials.
 */

#ifndef PANELIZE_H
#define PANELIZE_H

#include <array>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

struct PANEL_SOURCE
{
    const BOARD* board = nullptr;
    std::string  name;          ///< shown in the report and the preview
    int          nx = 1;
    int          ny = 1;
    bool         yinyang = false;   ///< every other copy turned by 180 degrees
};

struct PANEL_OPTIONS
{
    std::string separation = "tabs";   ///< "tabs", "mousebites" or "vscore"
    double      spacing = 2.0;         ///< milled channel between copies and to the rails, mm (0 for vscore)
    std::string rails = "tb";          ///< "tb", "lr", "all" or "none"
    double      railWidth = 5.0;
    std::string arrange = "row";       ///< several boards: "row" (side by side) or "column" (one under the other)
    double      tabWidth = -1;         ///< mm along the edge; < 0: 3, or 5 for mouse bites
    int         tabsPerEdge = 0;       ///< 0: one per 35 mm of edge, 1 to 4
    double      mbDrill = 0.5;
    double      mbPitch = 0.75;
    double      mbOffset = 0.25;
    std::string fiducials;             ///< "top", "both", "none"; empty: top, both when parts sit on the bottom
    bool        toolingHoles = true;
    double      toolingDrill = 2.0;
    std::string name;                  ///< written on the rail ("" leaves the label out)
    bool        label = true;
    bool        dimensions = true;     ///< the panel's and the first copy's size on User.Drawings

    // the panel checks
    double millDiameter = 2.0;         ///< the router bit that mills the channels
    double vscoreClearance = 0.4;      ///< copper to a V-score line
    double cutClearance = 0.3;         ///< copper to a row of mouse bites
    double minWidth = 50, minHeight = 50;     ///< smallest panel the assembly line takes
    double maxWidth = 480, maxHeight = 480;   ///< largest the fab makes
};

struct PANEL_CHECK
{
    std::string severity;   ///< "error" or "warning"
    std::string code;
    std::string text;
    double      x = 0;
    double      y = 0;
    int         board = 0;  ///< the copy (1-based), 0 for the panel
};

struct PANEL_COPY
{
    int    n = 0;          ///< 1-based, the number in its nets' prefix
    int    source = 0;     ///< index into the sources
    double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    bool   rotated = false;
    int    tabs = 0;

    double w() const { return x1 - x0; }
    double h() const { return y1 - y0; }
};

struct PANEL_RESULT
{
    std::unique_ptr<BOARD, void ( * )( BOARD* )> panel{ nullptr, nullptr };
    double                   width = 0;
    double                   height = 0;
    int                      tabs = 0;
    int                      holes = 0;
    int                      vscores = 0;
    std::vector<PANEL_COPY>  copies;
    std::vector<std::array<double, 2>> sizes;   ///< each source's outline size
    std::vector<PANEL_CHECK> checks;
    std::vector<std::string> warnings;
};

/// Throws ANALYSIS_ERROR when the sources or options cannot make a panel.
PANEL_RESULT Panelize( const std::vector<PANEL_SOURCE>& aSources, const PANEL_OPTIONS& aOptions );

PANEL_OPTIONS PanelOptionsFromJson( const nlohmann::json& aRequest );

/// The report without the text: sizes, counts, copies, checks, warnings.
nlohmann::json PanelReportJson( const PANEL_RESULT& aResult, const std::vector<PANEL_SOURCE>& aSources );

/// The panel's outline for a preview: Edge.Cuts and V-score lines (arcs as short lines), holes, box.
nlohmann::json PanelPreviewJson( const BOARD* aPanel );

/// kind "panelize": {boards: [{text?, name, nx, ny, yinyang}], ...options}.  A board without text is the open one;
/// without boards, the open board nx by ny.  Answers the report, the panel's file text and its preview.
nlohmann::json PanelizeJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/// A board from its file's text (throws ANALYSIS_ERROR when it is not one); the caller deletes it.
BOARD* ReadBoardText( const std::string& aText );

/// The board file's text (KiCad's own writer).
std::string BoardText( const BOARD* aBoard );

} // namespace ANALYSIS

#endif // PANELIZE_H
