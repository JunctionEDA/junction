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

// router/fanout.ts.  Fine-pitch fan-out before routing: every connected pin of a fine-pitch row gets its escape laid
// analytically, off the grid, before any track is searched for, and its connections start from the escape's end.
//
// Ported from Copper's router v2 (src/copper_kicad/pcb/v2/fanout.py and flow.py; MIT licence,
// github.com/claynicholson/copper-kicad-mcp):
// - ring fan: a straight stub out of the pad to a ring parallel to the row, or a 45-degree leg on to a slot on a
//   higher ring; slots keep pad order, so the escapes cannot cross;
// - lane kept: no escape (stub, leg or via) may close the outward lane of any other connected pad of the row;
// - via escapes for pins whose net must change layer, matched to via sites by min-cost flow; every proposal is
//   checked exactly against the rules and an illegal one is dropped and the flow solved again.

#ifndef AR_FANOUT_H
#define AR_FANOUT_H

#include "ar_grid.h"

namespace ANALYSIS
{
namespace AR
{

struct FanPad
{
    std::string name;
    Pt          p{};
    double      len = 0, across = 0;
    int         layer = 0;
};

using FanPadP = std::shared_ptr<FanPad>;

/// Pads sorted along t; n points out of the part.
struct FanRow
{
    Pt                   n{}, t{};
    std::vector<FanPadP> pads;
};

struct FanJob
{
    FanPadP     pad;
    std::string net;
    double      w = 0, clr = 0, viaD = 0, viaDrill = 0;
    Pt          partner{};
    double      near_ = 0;
    bool        offLayer = false;
    std::optional<std::string> blocker;
    bool        hasSmall = false;   ///< the smallest via the rules allow, tried where the class's via fits nowhere
    double      smallViaD = 0, smallViaDrill = 0;
};

using FanJobP = std::shared_ptr<FanJob>;

struct Lane
{
    double t = 0, lane = 0, a = 0, b = 0, w = 0, cl = 0;
    bool   real = false;
};

struct Escape
{
    FanPadP     pad;
    std::string net;
    bool        isVia = false;       ///< kind: "ring" or "via"
    std::vector<std::array<Pt, 2>> segs;
    double      w = 0;
    std::optional<Pt> via;
    Pt          end{}, n{};
    std::optional<Lane> lane;
    double      cost = 0;
    // the fields of fanout.ts's Option
    double      a = 0, b = 0, d = 0;
    std::optional<std::string> bin, cut;
    int         seq = 0;
};

using EscapeP = std::shared_ptr<Escape>;

struct Boxed
{
    std::string pad, net, reason;
    std::vector<std::string> blockedBy;
};

struct FanCtx
{
    /// What a piece of copper of `net` on `layer` comes too close to: a net name, "edge", "keep-out" or "via";
    /// nothing when legal.
    std::function<std::optional<std::string>( const Shape&, int, const std::string&, double )> hit;
    /// The same for a through via of the job's net and size.
    std::function<std::optional<std::string>( const Pt&, const FanJob& )> viaHit;
    std::function<void( const EscapeP& )> place, unplace;
};

struct FanRowPad
{
    std::string name;
    Pt          p{};
    double      len = 0, across = 0;
    Pt          axis{};
    int         layer = 0;
};

/// The rows of one part's pads: pads of one size on one line, whose long axis points out of the part.
std::vector<FanRow> padRows( const std::vector<FanRowPad>& pads, const Pt& c );

std::vector<int> minCostFlow( int n, const std::vector<std::array<double, 4>>& edges, int s, int t, int want );

struct FanResult
{
    std::vector<EscapeP> escapes;
    std::vector<Boxed>   boxed;
};

/// Escape the jobs' pads of each row (see fanout.ts).
FanResult fanout( const std::vector<FanRow>& rows, JsMap<std::string, FanJobP>& jobs, const FanCtx& ctx, double depth = 0,
                  double spread = 0, bool isSmall = false );

} // namespace AR
} // namespace ANALYSIS

#endif
