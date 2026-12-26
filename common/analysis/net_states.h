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
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#pragma once

/**
 * The states a net can be in: what each pin on it can do (drive high, drive low, let go, pull up or down inside an
 * MCU), what the passive parts on it settle it to (a pull-up, a pull-down, a divider), and what that means for every
 * input on the net (reads 0, 1 or neither) and for an analog net (the range it can take).
 *
 * The input is neutral: a net, the pins on it with what is known about each (from a datasheet, or a typical value of
 * its kind, and saying which), the resistors and capacitors from it to other nets and the voltages of the nets that
 * are rails.  The schematic (eeschema/sim/sim_net_states_sch.cpp) and the board build it from their connectivity.
 *
 * Each state is a DC solve of the one node: every driver is a source behind its output resistance, every resistor
 * to a rail a conductance, every internal pull a resistance to its supply.  Nothing is made up: a figure that is not
 * known takes a typical value of the pin's kind and the state says so (estimated = true and its source); a level
 * that cannot be known (a driver whose supply is not known) is left out and the state says why.
 */

#include <cmath>
#include <map>
#include <string>
#include <vector>

#include <nlohmann/json_fwd.hpp>


/// A figure and where it came from ("datasheet p.4", "typical", "value", "rail +3V3").  NAN when not known.
struct NET_STATE_FACT
{
    double      value = NAN;
    std::string source;

    NET_STATE_FACT() = default;
    NET_STATE_FACT( double aValue, const std::string& aSource ) : value( aValue ), source( aSource ) {}

    bool has() const { return std::isfinite( value ); }
};


/// One pin on the net.
struct NET_STATE_PIN
{
    std::string ref;
    std::string number;
    std::string name;
    std::string type; ///< KiCad's pin type names: "input", "output", "bidirectional", "tri_state", "passive",
                      ///< "free", "unspecified", "power_in", "power_out", "open_collector", "open_emitter",
                      ///< "no_connect"
    std::string kind; ///< the part's class (SIM_MODEL_ESTIMATE::Classify words): "mcu", "ic", "opamp", "ldo",
                      ///< "buck", "boost", "led", "diode", "transistor", "connector", ... or "" when not known

    bool gpio = false;      ///< a configurable MCU I/O: it can drive, let go, and pull up or down inside
    bool analog = false;    ///< the pin has an analog function (ADC input, DAC or op-amp output, reference)
    bool openDrain = false; ///< drives low only (open collector / open drain), whatever its pin type says

    NET_STATE_FACT supply;     ///< the I/O supply of the pin (V): its part's power rail
    NET_STATE_FACT voh, vol;   ///< output levels (V)
    NET_STATE_FACT vih, vil;   ///< input thresholds (V)
    NET_STATE_FACT pullUp;     ///< an internal pull-up that firmware can turn on (Ohm)
    NET_STATE_FACT pullDown;   ///< an internal pull-down (Ohm)
    NET_STATE_FACT drive;      ///< rated output current (A)
    NET_STATE_FACT rout;       ///< output resistance while driving (Ohm)
    NET_STATE_FACT analogMin;  ///< analog range: an ADC input's span, an op-amp output's swing (V)
    NET_STATE_FACT analogMax;
    NET_STATE_FACT fixed;      ///< a power output's set voltage (a regulator's VOUT)

    /// "U1:4"
    std::string Key() const { return ref + ":" + number; }
    /// "U1 PA3", or "U1 pin 4" when the pin has no name
    std::string Label() const;
};


/// A resistor from the net to another net.
struct NET_STATE_RESISTOR
{
    std::string    ref;
    std::string    pin;       ///< its pin on this net
    double         ohms = NAN;
    std::string    source;    ///< where its value came from ("value")
    std::string    otherNet;
    std::string    otherPin;
    NET_STATE_FACT otherV;    ///< the other net's voltage when it is a rail (else taken from the input's rails)
};


/// A capacitor from the net to another net.
struct NET_STATE_CAP
{
    std::string ref;
    std::string pin;
    double      farads = NAN;
    std::string otherNet;
};


struct NET_STATE_INPUT
{
    std::string                     net;
    NET_STATE_FACT                  rail;     ///< the net itself is a rail at this voltage (a power symbol, a regulator)
    NET_STATE_FACT                  measured; ///< a simulated or measured voltage: the states that agree with it say so
    std::vector<NET_STATE_PIN>      pins;
    std::vector<NET_STATE_RESISTOR> resistors;
    std::vector<NET_STATE_CAP>      caps;
    std::map<std::string, NET_STATE_FACT> rails; ///< net name -> voltage, for the far ends of the resistors
};


/// The current into one pin (A; negative when the pin sources it).
struct NET_STATE_CURRENT
{
    std::string pin;   ///< "U1:4", "R3:2"
    double      current = 0;
    std::string note;  ///< "exceeds the rated 8 mA (typical)"
};


/// What an input on the net reads in a state.
struct NET_STATE_READING
{
    std::string pin;    ///< "U2:5"
    std::string label;  ///< "U2 SDA"
    std::string reads;  ///< "0", "1", "undefined" (between the thresholds or floating), "unknown" (no thresholds),
                        ///< for an analog input "in range" / "out of range"
    double      vil = NAN, vih = NAN;
    std::string source; ///< where the thresholds came from
};


struct NET_STATE
{
    std::string name;   ///< "U1 PA3 drives high", "Pulled up by R4", "Contention: U1 PA3 high, U2 pin 4 low"
    std::string kind;   ///< "rail", "driven_high", "driven_low", "released", "pulled", "floating",
                        ///< "internal_pull_up", "internal_pull_down", "contention", "analog_range", "unknown"
    double      voltage = NAN;            ///< NAN when floating or not known
    double      vmin = NAN, vmax = NAN;   ///< an analog range
    std::vector<NET_STATE_CURRENT> currents;
    std::vector<NET_STATE_READING> readings;
    std::vector<std::string>       conditions;
    bool        estimated = false;  ///< a typical figure went into it
    std::string source;             ///< the figures' sources: "datasheet p.4, typical" or "values"
    bool        matches = false;    ///< agrees with the input's measured voltage
};


struct NET_STATE_RESULT
{
    std::string              net;
    std::string              role;   ///< "rail", "digital", "analog", "passive", "unconnected"
    std::vector<NET_STATE>   states;
    std::vector<std::string> notes;  ///< what was left out, and why
};


class NET_STATES
{
public:
    static NET_STATE_RESULT Analyze( const NET_STATE_INPUT& aInput );

    /// A rail's voltage written in its net name: "GND" 0, "+3V3" 3.3, "VCC_5V" 5, "+1V8" 1.8, "-12V" -12.  NAN if none.
    static double RailVoltageOfName( const std::string& aNet );

    /// True for a ground net's name (GND, GNDA, AGND, VSS, 0, ...).
    static bool IsGroundName( const std::string& aNet );

    /// The typical figures of a pin's kind filled in where the input has none (each marked "typical").
    static void FillTypical( NET_STATE_PIN& aPin );

    static NET_STATE_INPUT InputFromJson( const nlohmann::json& aJson );
    static nlohmann::json  ToJson( const NET_STATE_INPUT& aInput );
    static nlohmann::json  ToJson( const NET_STATE_RESULT& aResult );

    /// { op: "net_states", input: <InputFromJson> } -> ToJson( Analyze() ), or { error }.
    static nlohmann::json AnalyzeJson( const nlohmann::json& aInput );
};
