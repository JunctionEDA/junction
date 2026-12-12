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
 * @file main_paths.h
 * View > Main Path View (kind "main_paths"): the ratsnest of a board the way a person plans placement, after Zuken's
 * Main Path View.  The small parts (two-pad resistors, capacitors, inductors, ferrites, diodes) are folded away and
 * only the connections between the main devices (chips, connectors, modules: three pads or more) are drawn: directly
 * on one net, or through a chain of series parts (U1 -> R5 -> U2 is one line U1 to U2, through R5).  Each pair of
 * devices becomes one bundle with the number of connections and the nets, so the picture says which devices belong
 * next to each other and how far apart they now stand.  "power" mode draws the supply nets instead: which devices
 * each rail feeds, as a tree from the rail's source.
 */

#ifndef MAIN_PATHS_H
#define MAIN_PATHS_H

#include <string>
#include <vector>

#include <nlohmann/json.hpp>

class BOARD;

namespace ANALYSIS
{

struct MAIN_PATH_OPTIONS
{
    std::string mode = "main";   ///< "main" (signals between devices) or "power" (the supply nets)
    int         minPads = 3;     ///< a footprint with this many pads with a net or more is a main device
    double      maxMm = 0;       ///< > 0: flag a bundle whose devices stand further apart than this
    std::vector<std::string> nets;   ///< only these nets (empty: every net)
};

struct MAIN_PATH_LINE
{
    std::string fromPad, toPad;   ///< "U1.3"
    double      x1 = 0, y1 = 0, x2 = 0, y2 = 0;
    std::string net;              ///< the net at the first pad
    std::vector<std::string> through;   ///< the small parts the connection passes through, in order
};

struct MAIN_PATH_LINK
{
    std::string a, b;             ///< the two devices (references), a < b
    double      ax = 0, ay = 0, bx = 0, by = 0;   ///< their centres (the middle of their pads)
    int         count = 0;        ///< connections between them
    std::vector<std::string> nets;
    double      mm = 0;           ///< centre to centre
    bool        far_ = false;      ///< further apart than maxMm
};

struct MAIN_PATH_RESULT
{
    std::vector<std::string>    devices;   ///< the main devices, by reference
    int                         folded = 0;   ///< small parts folded away
    std::vector<MAIN_PATH_LINE> lines;
    std::vector<MAIN_PATH_LINK> links;     ///< most connections first
    struct RAIL
    {
        std::string              net;
        std::vector<std::string> devices;
        int                      pads = 0;
    };
    std::vector<RAIL> rails;               ///< power mode
};

MAIN_PATH_RESULT MainPaths( const BOARD* aBoard, const MAIN_PATH_OPTIONS& aOptions );

/// kind "main_paths": {mode?, min_pads?, max_mm?, nets?} answers the devices, links, lines and rails.
nlohmann::json MainPathsJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
