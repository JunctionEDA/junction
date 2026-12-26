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

#pragma once

/**
 * The current in every wire segment of a net, from the currents ngspice computed at the net's pins.
 *
 * A net on a sheet is a graph of wire segments: its nodes are the segments' ends (a segment is split where a pin,
 * a label or another segment's end lies on it), its edges the segments.  The pins of the parts inject their
 * currents at their nodes (a pin's SPICE current is the current into the part, so the wire gives it up there).
 * Labels, power symbols, sheet pins and pins whose current is not known are where the net leaves this sheet's
 * wires: they are joined into one node that takes whatever the pins here do not balance.
 *
 * In a tree the currents follow from Kirchhoff's current law alone.  A loop's share is split as wires of equal
 * resistance per unit length would split it: the graph's Laplacian, weighted by 1/length, is solved for node
 * potentials (conjugate gradients), and each segment carries the difference of its ends over its length.
 */

#include <kiid.h>
#include <math/vector2d.h>

#include <map>
#include <string>
#include <vector>

#include <wx/string.h>

class NETLIST_EXPORTER_SPICE;
class SCH_SHEET_PATH;


/// The current in one wire segment (or one piece of a wire split where something connects to its middle).
struct SIM_WIRE_CURRENT
{
    KIID     wire;        ///< the SCH_LINE the piece belongs to
    VECTOR2I start, end;  ///< the piece (internal units)
    double   current = 0; ///< |I| in A
    int      dir = 1;     ///< 1: the current flows start -> end, -1: end -> start
    wxString net;
};


/// One wire segment of the pure solver.
struct SIM_WIRE_SEGMENT
{
    KIID     wire;
    VECTOR2I start, end;
};


/// A current entering the wire graph at a point (A): a pin's SPICE current negated.
struct SIM_WIRE_INJECTION
{
    VECTOR2I at;
    double   current = 0;
};


/// What the schematic-facing solve found besides the currents.
struct SIM_PROBE_REPORT
{
    std::vector<wxString> unknownPins;    ///< "REF:pin" of the net on this sheet with no current given
    int                   boundaries = 0; ///< labels, power symbols and sheet pins of the net on this sheet
    double                offSheet = 0;   ///< current leaving the sheet's wires at those (A)
    double                residual = 0;   ///< current that had nowhere to go (a wire island with no boundary)
};


class SIM_PROBE
{
public:
    /**
     * The pure solver.  aInjections: currents into the graph at points; aBoundaries: points joined into the node
     * that takes the imbalance.  Points that lie on no segment are ignored.  aResidual (optional): the summed
     * imbalance of the islands that touch no boundary (zero when the injections balance).
     */
    static std::vector<SIM_WIRE_CURRENT> Solve( const std::vector<SIM_WIRE_SEGMENT>&   aWires,
                                                const std::vector<SIM_WIRE_INJECTION>& aInjections,
                                                const std::vector<VECTOR2I>& aBoundaries, double* aResidual = nullptr,
                                                double* aIntoBoundaries = nullptr );

    /**
     * The currents in the wires of net aNet on one sheet.  aNet: the net's name as the connection graph has it
     * ("/out", "GND") or as SPICE has it ("/root/out"... see NETLIST_EXPORTER_SPICE::ConvertToSpiceMarkup).
     * aPinCurrents: "REF:pin" -> the current into the part at that pin (A), as ngspice reports it.
     */
    static std::vector<SIM_WIRE_CURRENT> WireCurrents( const SCH_SHEET_PATH& aSheet, const wxString& aNet,
                                                       const std::map<wxString, double>& aPinCurrents,
                                                       SIM_PROBE_REPORT*                 aReport = nullptr );

    /**
     * The current into every pin of every part of a netlist ("REF:pin" -> A), from ngspice's vectors at one
     * point (vector name -> value; "r1#branch", "q1:c#branch", "v.xu1.vi1#branch", or "I(...)" forms; any case).
     * Estimated parts use their sense sources; two terminal parts give +I to their first pin and -I to their
     * second; other parts their "<item>:<pin>" vectors.  A pin with no vector is left out.
     */
    static std::map<wxString, double> PinCurrents( const NETLIST_EXPORTER_SPICE&        aExporter,
                                                   const std::map<std::string, double>& aVectors );

    /// Whether a connection's name is aNet (as the schematic or SPICE writes it).
    static bool NetIs( const wxString& aConnectionName, const wxString& aNet );
};
