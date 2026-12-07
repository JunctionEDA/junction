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
 * @file si_channel.h
 * Channel compliance for a serial link or a fast bus (the web editor's sim/si-channel.ts, line for line): the routed
 * channel's transfer function from the driver's source to the receiver's die in the frequency domain (each line
 * lossy: skin-effect conductor loss and the dielectric's loss tangent; vias, stubs, the other receivers and the
 * terminations as the loads they are; or a Touchstone file of the channel), its pulse response, and the eye a long
 * pseudo-random pattern opens at the receiver's latch after a transmitter FFE, a receiver CTLE and a DFE, set from the
 * arguments or from the parameters of the parts' .ami files.  The eye's height and width at the target bit error
 * ratio are checked against the interface's mask.
 */

#ifndef SI_CHANNEL_H
#define SI_CHANNEL_H

#include <map>
#include <optional>
#include <string>
#include <variant>
#include <vector>

#include "si_wave.h"

namespace ANALYSIS
{

struct AMI_PARAMS
{
    std::string                                                 kind = "unknown";   ///< tx, rx or unknown
    std::optional<std::vector<double>>                          ffe;
    std::optional<double>                                       ctleDb;
    std::optional<int>                                          dfeTaps;
    std::optional<double>                                       dfeLimit;
    std::vector<std::pair<std::string, std::variant<double, std::string>>> params;
    std::string                                                 executable;
    std::vector<std::string>                                    notes;
};

/// The parameter tree of an .ami file, read for the equaliser settings it declares.
AMI_PARAMS AmiParams( const std::string& aText );

struct EYE_MASK
{
    double      heightMv = 0, widthUi = 0;
    std::string source;
};

struct CHANNEL_OPTIONS
{
    std::string                         net, driver, receiver;
    std::optional<double>               rateGbps;
    PIN_MODELS                          models;
    bool                                ffeAuto = false;
    std::optional<std::vector<double>>  ffe;
    bool                                ctleAuto = false;
    std::optional<double>               ctleDb;
    std::optional<int>                  dfeTaps;
    std::optional<double>               dfeLimit;
    std::string                         txAmi, rxAmi;   ///< the .ami files' text
    std::string                         touchstone, touchstoneName;
    std::vector<int>                    ports;
    std::optional<int>                  prbs, bits;
    std::optional<double>               rjPs, djUi, noiseMv, ber;
    std::optional<EYE_MASK>             mask;
    std::string                         maskName;
    std::optional<bool>                 diff;
    std::string                         corner = "typ";
};

struct EYE_RESULT
{
    std::string           net, partner, driver, receiver;
    double                rateGbps = 0, uiPs = 0;
    bool                  differential = false;
    std::string           source;   ///< routing or touchstone
    double                lossDbNyquist = 0;
    std::optional<double> routeMm, routeNs;

    struct
    {
        std::vector<double> ffe;
        double              ctleDb = 0;
        std::vector<double> dfe;
    } equalisation;

    struct
    {
        double heightMv = 0, widthUi = 0, widthPs = 0, heightAtBerMv = 0, widthAtBerUi = 0, centrePs = 0;
        double level[2] = { 0, 0 };
    } eye;

    EYE_MASK mask;
    bool     pass = false;

    std::string interfaceName;   ///< the interface the pins are modelled as (DDR3 SSTL15, USB 2.0 HS ...)
    std::string termination;     ///< the receiver's termination in words
    std::vector<NET_SECTION> sections;   ///< the routed channel's sections, the way to the receiver first
    /// The DC level the receiver's termination holds the signal at, mV: the eye's levels are this much above their
    /// own (a DDR line terminated to VTT swings round VTT); 0 for a pair or an unterminated input.
    double      offsetMv = 0;
    double   marginHeightMv = 0, marginWidthUi = 0;

    struct
    {
        std::vector<double> tPs, v;
        double              cursorPs = 0, mainMv = 0, isiMv = 0;
    } pulse;

    struct
    {
        int                   nx = 0, ny = 0;
        double                v0 = 0, v1 = 0;
        std::vector<uint32_t> counts;
    } density;

    struct
    {
        std::vector<double> fGhz, db;
    } insertion;

    struct FINDING
    {
        std::string level, text;
    };
    std::vector<FINDING> findings;

    std::optional<AMI_PARAMS> amiTx, amiRx;
    std::vector<std::string>  notes;
};

/// The line rate an interface runs at by the net's name, Gb/s (0 when unknown) and its mask's name.
void RateInterface( const std::string& aNet, std::string& aName, std::optional<double>& aRate );

EYE_RESULT               SiChannel( const PHYSICS* aPhys, const CHANNEL_OPTIONS& aOptions );
std::vector<std::string> ChannelSummary( const EYE_RESULT& aResult );

} // namespace ANALYSIS

#endif
