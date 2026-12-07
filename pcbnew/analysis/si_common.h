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
 * @file si_common.h
 * Small pieces the signal integrity engines share (si_check, si_topology, si_wave, si_channel, si_ddr): the
 * regular expressions of the net names, JavaScript's rounding and number printing (so the messages read exactly as
 * the web editor's), track geometry and the stackup as a list of copper and dielectric items.
 */

#ifndef SI_COMMON_H
#define SI_COMMON_H

#include <string>
#include <vector>

#include "board_physics.h"

namespace ANALYSIS
{

/// A cached ECMAScript regex search (case-insensitive unless told otherwise).
bool Rx( const std::string& s, const char* aRe, bool aIcase = true );

/// The first match of a regex and its groups; empty when it does not match.
std::vector<std::string> RxMatch( const std::string& s, const char* aRe, bool aIcase = true );

std::string Upper( std::string s );

/// Math.round: halves round up.
double JsRound( double v );
double JR2( double v );
double JR3( double v );

/// A number as JavaScript prints it (`${x}`): the shortest form that reads back the same.
std::string Js( double v );

/// A track's point at u and its direction (integrity-base.ts trackAt).
void   TrackAt( const PHYS_TRACK& t, double u, double& x, double& y, double& dx, double& dy );
/// Its length (an arc as 48 chords, as integrity-base.ts measures it).
double TrackLength( const PHYS_TRACK& t );
double SegDist( double x1, double y1, double x2, double y2, double x, double y );
double DistToTrack( const PHYS_TRACK& t, double x, double y );
bool   InsideRing( const RING& pts, double x, double y );

/// The stackup top down as copper and dielectric items; a dielectric built of sublayers is one item.
struct STACK_ITEM
{
    bool        cu;
    std::string name;
    double      t, z, er;
};

std::vector<STACK_ITEM> StackItems( const STACK& s );

} // namespace ANALYSIS

#endif
