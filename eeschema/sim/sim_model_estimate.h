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
 * Estimated SPICE models for the parts of a schematic that have none: a symbol with no Sim.* fields that KiCad
 * cannot infer (it infers R, L, C, V and I) gets a small subcircuit built from what is known about it: the power
 * facts read from its datasheet (common/datasheet/datasheet_power.cpp: supply current, quiescent current, output
 * and feedback voltage, forward voltage, output current, efficiency), its pins' names and electrical types, and its
 * value, description and part number.  What is not known takes a typical value of its class, and says so.
 *
 * The models are deliberately simple so that ngspice converges on them: behavioural B sources (regulators as
 * transconductance stages with dropout, current limit and quiescent current; ICs as a supply current sink per power
 * pin with high impedance I/O), .model D for diodes, LEDs and zeners, level 1 MOSFETs and Gummel-Poon BJTs with
 * typical figures, a single pole op-amp with slew rate and rail limits, a crystal's motional branch.
 *
 * Every estimate says it is one: estimated = true, the source of its figures ("datasheet p.N" or "typical values")
 * and the list of its parameters with where each came from.  Every port of the subcircuit goes through a 0 V sense
 * source, so the current into each pin of the part is a vector ngspice saves (I(v.<item>.<sense>)).
 *
 * The netlist exporter (NETLIST_EXPORTER_SPICE::OPTION_ESTIMATE_MODELS) inserts them; it is off by default, so
 * kicad-cli and the classic simulator write the netlist they always wrote.
 */

#include <pin_type.h>

#include <map>
#include <string>
#include <vector>

#include <nlohmann/json_fwd.hpp>

class SCH_SHEET_PATH;
class SCH_SYMBOL;
class wxString;

namespace DATASHEET
{
struct POWER_FACTS;
}


/// One pin of the part as the estimator sees it (every unit's pins: SPICE treats the package as one element).
struct SIM_ESTIMATE_PIN
{
    std::string        number;
    std::string        name;
    ELECTRICAL_PINTYPE type = ELECTRICAL_PINTYPE::PT_UNSPECIFIED;
    int                unit = 0;
    bool               drivesLoad = false; ///< used as an output: it drives an LED (through a resistor)
};


/// What the estimator reads from a symbol: its texts and its pins.  Plain data, so it can be built in a test.
struct SIM_ESTIMATE_PART
{
    std::string                   ref;
    std::string                   value;
    std::string                   description;
    std::string                   keywords;
    std::string                   libId; ///< "Library:Name"
    std::string                   footprint;
    std::string                   mpn;       ///< the MPN-like field, if the symbol has one
    std::string                   datasheet; ///< the Datasheet field (a URL or a file)
    std::vector<SIM_ESTIMATE_PIN> pins;
};


/// One figure of an estimated model: its name, value in SI units, unit and where it came from.
struct SIM_ESTIMATE_PARAM
{
    std::string name;
    double      value = 0;
    std::string unit;
    std::string from; ///< "datasheet p.N", "value", "part family", "typical"
};


struct SIM_ESTIMATE
{
    std::string ref;
    std::string kind;              ///< "ldo", "buck", "boost", "mcu", "ic", "opamp", "led", "diode", "zener", "tvs",
                                   ///< "bjt", "mosfet", "crystal", "oscillator", "fuse", "ferrite", "switch",
                                   ///< "jumper", "battery", "connector", "test_point", "mounting_hole", "unknown"
    bool        estimated = true;  ///< always true: an estimate is never an exact model
    bool        simulated = false; ///< false: left out of the netlist (a connector, or nothing could be made)
    std::string source;            ///< "datasheet p.N" when any figure came from the datasheet, else "typical values"
    std::string note;              ///< what the model does, or why the part is left out
    std::vector<SIM_ESTIMATE_PARAM> params;

    std::string                        subckt; ///< the .subckt name ("EST_U1")
    std::string                        spice;  ///< the whole ".subckt ... .ends" text
    std::vector<std::string>           ports;  ///< symbol pin numbers in the order of the subcircuit's ports
    std::map<std::string, std::string> senses; ///< pin number -> its sense source inside the subcircuit ("vi1")

    /// The vector of the current into pin aPin for an instance named aItemName ("XU1"): "I(v.xu1.vi1)".
    std::string CurrentVector( const std::string& aItemName, const std::string& aPin ) const;
};


class SIM_MODEL_ESTIMATE
{
public:
    /// The class of the part, from its reference, texts and pins (the same words as SIM_ESTIMATE::kind).
    static std::string Classify( const SIM_ESTIMATE_PART& aPart );

    /**
     * The estimated model of a part.  aFacts: the part's datasheet power facts as DATASHEET::PowerFactsJson writes
     * them (nullptr or an object with "error" when there are none).
     */
    static SIM_ESTIMATE For( const SIM_ESTIMATE_PART& aPart, const nlohmann::json* aFacts );

    /// The same for a symbol of a schematic: its fields resolved on aSheet (and aVariant).
    static SIM_ESTIMATE For( const SCH_SYMBOL& aSymbol, const SCH_SHEET_PATH* aSheet, const nlohmann::json* aFacts,
                             const wxString& aVariant );
    static SIM_ESTIMATE For( const SCH_SYMBOL& aSymbol, const SCH_SHEET_PATH* aSheet,
                             const DATASHEET::POWER_FACTS* aFacts, const wxString& aVariant );

    /// What the estimator reads from a symbol.
    static SIM_ESTIMATE_PART PartOf( const SCH_SYMBOL& aSymbol, const SCH_SHEET_PATH* aSheet,
                                     const wxString& aVariant );

    /// True when the symbol has no simulation model fields (no Sim.* but Sim.Pins, no legacy Spice_*): a candidate
    /// for estimation.
    static bool HasNoSimFields( const SCH_SYMBOL& aSymbol );

    /// Whether a datasheet would improve the estimate of a part of this kind (regulators, ICs, LEDs, ...).
    static bool WantsDatasheet( const std::string& aKind );

    /// { ref, kind, estimated, simulated, source, note, params: [ { name, value, unit, from } ], subckt, spice,
    ///   ports, senses }
    static nlohmann::json ToJson( const SIM_ESTIMATE& aEstimate );

    /// A voltage written in a value or part number: "3V3", "3.3V", "AMS1117-3.3", "LM7805", "BZX84C5V1".  NAN if none.
    static double VoltageIn( const std::string& aText );

    /// A frequency written in a value: "16MHz", "32.768kHz", "8M".  NAN if none.
    static double FrequencyIn( const std::string& aText );
};
