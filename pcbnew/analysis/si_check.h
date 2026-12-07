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
 * @file si_check.h
 * Signal integrity checks on a laid-out board, for its fast nets, ported line for line from the web editor's
 * server/web/domains/pcb/sim/si-check.ts (and the helpers of integrity-base.ts it uses):
 *
 *   reference plane   every track is walked in short steps; at each step the copper above and below it is looked up
 *                     layer by layer through the stackup (the zone fills, so pour the board first).  The nearest pour
 *                     is the track's return path.  The step is solid when that pour is on the next copper layer and
 *                     covers a band of `margin` dielectric heights either side of the track's edges (Johnson and
 *                     Graham, High-Speed Digital Design, 5.6); near an edge when the band runs off the pour; far when
 *                     the next layer has nothing there and the return is a layer further away; over a gap when no
 *                     pour is under it at all.  A reference that changes net under a track crosses a split, which
 *                     a stitching capacitor within `return_via_mm` carries.
 *   return vias       where a fast net changes layer and its reference changes with it, a via of the reference's net
 *                     or a capacitor between the two references within `return_via_mm` (TI SPRAAR7: 200 mil).
 *   via stubs         the barrel past the last layer a signal via is joined on, less any backdrill, kept under
 *                     300 mil per Gb/s of line rate (Bogatin); a stub too long gets a backdrill planned for it, its
 *                     depth as KiCad writes it (BOARD_STACKUP::GetDrillDepth).
 *   antennas          an antenna's own copper and the keep-outs that clear pours under it are not walked; a plane
 *                     voided on purpose under a feed makes the deeper plane its reference; an RF feed is checked for
 *                     a ground via fence down both sides (rf.fence).
 */

#ifndef SI_CHECK_H
#define SI_CHECK_H

#include <map>
#include <optional>
#include <string>
#include <vector>

#include "board_physics.h"

namespace ANALYSIS
{

/// The kind of a net from its name (router/netkind.ts netKind): "analog", "rf", "switching", "fast", "digital",
/// "supply".
std::string NetKind( const std::string& aNet );
/// The two nets of a differential pair by name (router/netkind.ts pairName): true when the net is one of a pair.
bool        IsPairNet( const std::string& aNet );
/// The usual impedance of a net from its name (router/impedance.ts usualImpedance): 90, 100, 50 or 0.
double      UsualImpedance( const std::string& aNet, bool aPaired );
/// The fast interface a pair belongs to by name (ai/interfaces.ts pairInterface), "" when the name does not say.
std::string PairInterface( const std::string& aName );
/// The line rate of one lane of an interface, Gb/s (ai/interfaces.ts LINE_RATE_GBPS); < 0 when not known.
double      LineRateGbps( const std::string& aInterface );


struct SI_OPTIONS
{
    std::vector<std::string>      nets;          ///< only these (default: the board's fast nets)
    bool                          all = false;   ///< scope "all": every signal net with tracks
    double                        margin = 3;    ///< plane band each side, dielectric heights
    double                        step = 0.1;    ///< sample step along tracks, mm
    double                        returnViaMm = 5.08;
    double                        rateGbps = 0;  ///< 0: by interface
    std::map<std::string, double> rates;         ///< per net
    double                        maxStubMm = 0; ///< 0: by rate
    bool                          hasBackdrillOversize = false;
    double                        backdrillOversize = 0.2;
    bool                          hasBackdrillResidual = false;
    double                        backdrillResidualMm = 0.2;
    double                        perforationMm = 0.6;
};


struct SI_FINDING : FINDING
{
    std::string              net;
    std::optional<double>    lengthMm;
    std::vector<std::string> refs;
};


struct SI_NET
{
    std::string                   net, kind, iface;
    std::optional<double>         rateGbps;
    double                        lengthMm = 0;
    std::vector<std::string>      layers;
    std::vector<std::pair<std::string, double>> reference;   ///< "In1.Cu GND" -> mm, in the order first met
    double                        solidPct = 0, gapMm = 0, edgeMm = 0, farMm = 0;
    int                           splits = 0, vias = 0;
    std::optional<double>         antennaMm, worstStubMm, maxStubMm;
};


struct SI_VIA
{
    std::string              net, id;
    PT                       at;
    std::vector<std::string> joined;
    std::string              spanTop, spanBottom;
    double                   stubTopMm = 0, stubBottomMm = 0;
    std::optional<double>    resonanceGhz, limitMm;
    bool                     backdrilled = false, ok = true;
};


struct SI_BACKDRILL_PLAN
{
    std::string net, id, key, start, end, mustNotCut, warning;
    PT          at;
    double      size = 0, stubBeforeMm = 0, stubAfterMm = 0, depthMm = 0;
};


struct SI_RESULT
{
    bool                           ok = true;
    std::string                    stackup;
    std::vector<SI_NET>            nets;
    std::vector<SI_FINDING>        findings;
    std::vector<SI_VIA>            vias;
    std::vector<SI_BACKDRILL_PLAN> backdrill;
    double                         marginH = 3, returnViaMm = 5.08, stepMm = 0.1;
    std::string                    stubRule;
    std::vector<std::string>       notes;
};


/// Run the checks.  Throws ANALYSIS_ERROR for a net that is not on the board.
SI_RESULT SiCheck( const PHYSICS& aPhys, const SI_OPTIONS& aOptions );

/// The short sentences a result opens with (si-check.ts siSummary).
std::vector<std::string> SiSummary( const SI_RESULT& aResult );

} // namespace ANALYSIS

#endif
