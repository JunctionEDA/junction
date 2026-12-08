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

#include <datasheet/pdf_text.h>

#include <cmath>
#include <map>
#include <string>
#include <vector>

/**
 * What a datasheet says about its parts' pins and packages, read from the text of its PDF (pdf_text.h):
 *
 *  - the packages it names ("LQFP48", "SOT23-6L", "8-pin SOIC", TI's "D (SOIC, 8)"), with a body size and pitch
 *    when the text gives one ("7 x 7 mm", "4*4mm 0.4mm");
 *  - each package's dimension table (the JEDEC letters A, b, D, E, E1, e, L ... with min / nom / max, in mm);
 *  - the pin lists: every pin-number column of a pin table (one per package when the table has several), and the
 *    pin numbers written beside names in a pinout drawing when there is no table.
 *
 * Nothing here is guessed silently: a value read from the datasheet says where it came from, and the wizard shows
 * everything for the person to check before a symbol or footprint is made.
 */
namespace DATASHEET
{

struct DIM
{
    double min = NAN, nom = NAN, max = NAN;

    bool   has() const { return !std::isnan( min ) || !std::isnan( nom ) || !std::isnan( max ); }
    double lo() const { return !std::isnan( min ) ? min : !std::isnan( nom ) ? nom : max; }
    double hi() const { return !std::isnan( max ) ? max : !std::isnan( nom ) ? nom : min; }
    double mid() const { return !std::isnan( nom ) ? nom : ( !std::isnan( min ) && !std::isnan( max ) ) ? ( min + max ) / 2 : lo(); }
};

/// The kinds of package the footprint builder makes (datasheet_part.h).
enum class FAMILY
{
    NONE,
    GULL2,     ///< SOIC, SOP, SSOP, TSSOP, MSOP
    GULL4,     ///< QFP, LQFP, TQFP
    NOLEAD2,   ///< DFN, SON, WSON
    NOLEAD4,   ///< QFN, VQFN, UFQFPN, LFCSP
    SOT,       ///< SOT-23, SC-70, TSOT: gull wing with the pins of a short side split unevenly
    BGA,       ///< BGA, WLCSP
    DIP,       ///< through hole, two rows
    CHIP       ///< two terminals
};

const char* FamilyName( FAMILY aFamily );
FAMILY      FamilyFromName( const std::string& aName );

struct PACKAGE_INFO
{
    std::string                name;          ///< as the datasheet writes it, e.g. "LQFP48"
    std::string                key;           ///< normalised for matching, e.g. "LQFP48"
    FAMILY                     family = FAMILY::NONE;
    std::string                familyWord;    ///< e.g. "LQFP"
    int                        pins = 0;
    double                     bodyX = 0, bodyY = 0;   ///< from text such as "7 x 7 mm" (mm)
    double                     pitch = 0;
    int                        mentions = 0;
    std::vector<int>           pages;          ///< 1-based
    std::map<std::string, DIM> dims;           ///< from its dimension table, mm
    int                        dimsPage = 0;   ///< 1-based, 0 = no table
};

struct PIN
{
    std::string number;
    std::string name;
    std::string type;          ///< as the table writes it ("I/O", "S", "Power")
    std::string description;
};

/// One list of pins: a pin-number column of a pin table, or a pinout drawing.
struct PIN_SET
{
    std::string      label;      ///< the column's heading ("LQFP48", "NO.") or "Pinout drawing"
    std::string      source;     ///< "table, pages 43-47" / "pinout drawing, page 1"
    std::string      key;        ///< the heading normalised (matches PACKAGE_INFO::key when it names a package)
    int              page = 0;   ///< first page, 1-based
    bool             bga = false;
    bool             named = false;   ///< its headings say it is a pin table
    std::vector<PIN> pins;
};

struct DATASHEET_INFO
{
    std::string               part;        ///< the part number the first page leads with, when one stands out
    int                       pageCount = 0;
    std::vector<PACKAGE_INFO> packages;    ///< most mentioned first
    std::vector<PIN_SET>      pinSets;     ///< best first
};

DATASHEET_INFO ReadDatasheet( const PDF_TEXT& aText );

/// The package's key ("LQFP-48" -> "LQFP48", "SOT23-6L" -> "SOT236").
std::string PackageKey( const std::string& aName );

/// The pin set that belongs to the package: a heading naming it, else the pin count that matches.  -1 if none.
int MatchPinSet( const DATASHEET_INFO& aInfo, const PACKAGE_INFO& aPackage );

} // namespace DATASHEET
