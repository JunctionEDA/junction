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
 * @file kibis_lite.h
 * The parts of an IBIS file the signal integrity simulation reads (the web editor's sim/kibis.ts parseKibis, itself
 * after eeschema/sim/kibis/ibis_parser.cpp): the components with their package and pins, the models with their type,
 * C_comp, voltage range, V-I tables, ramp and other subparameters, and the model selectors.  Kept apart from KIBIS
 * itself, which lives in eeschema and builds SPICE decks; the board's simulation only needs the tables.
 */

#ifndef KIBIS_LITE_H
#define KIBIS_LITE_H

#include <array>
#include <cmath>
#include <map>
#include <string>
#include <vector>

namespace ANALYSIS
{

using TMM = std::array<double, 3>;   ///< typ, min, max (NaN: NA)

struct IBIS_IV
{
    double V = NAN;
    TMM    I{ NAN, NAN, NAN };
};

struct IBIS_DVDT
{
    double dv = NAN, dt = NAN;
};

struct IBIS_MODEL
{
    std::string          name, type;
    TMM                  cComp{ NAN, NAN, NAN }, voltageRange{ NAN, NAN, NAN };
    std::vector<IBIS_IV> pulldown, pullup, gndClamp, powerClamp;
    std::array<IBIS_DVDT, 3> rampR, rampF;
    int                  rising = 0, falling = 0;   ///< how many [Rising Waveform] / [Falling Waveform] tables
    std::map<std::string, double> params;            ///< Vinh, Vinl, Vmeas, Rref, Vref ... by lower-case name
};

struct IBIS_PIN
{
    std::string number, signal, model;
    double      R = NAN, L = NAN, C = NAN;
};

struct IBIS_COMPONENT
{
    std::string           name;
    std::vector<IBIS_PIN> pins;
    TMM                   R{ NAN, NAN, NAN }, L{ NAN, NAN, NAN }, C{ NAN, NAN, NAN };
};

struct IBIS_FILE
{
    std::vector<IBIS_COMPONENT>                     components;
    std::vector<IBIS_MODEL>                         models;
    std::map<std::string, std::vector<std::string>> selectors;
};

IBIS_FILE ParseIbis( const std::string& aText );

} // namespace ANALYSIS

#endif
