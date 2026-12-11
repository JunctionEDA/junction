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
 * @file vendor_bom_board.h
 * A board's parts for the vendor BOM (common/collab/vendor_bom.cpp): the footprints bom.ts collect takes, and the
 * analysis kind vendor_bom on the open board.
 */

#ifndef VENDOR_BOM_BOARD_H
#define VENDOR_BOM_BOARD_H

#include <vector>

#include <collab/vendor_bom.h>

class BOARD;

namespace ANALYSIS
{

/// Every footprint that belongs on the BOM: not excluded from it, not do-not-populate, not board-only.
std::vector<VENDOR_BOM::BOM_PART> BoardBomParts( const BOARD* aBoard );

/// Analysis kind vendor_bom: VENDOR_BOM::BomJson on the board's lines (or the request's own).
nlohmann::json VendorBomJson( const BOARD* aBoard, const nlohmann::json& aRequest );

/**
 * Analysis kind price_chip: the price and stock chip of one footprint (VENDOR_BOM::PriceChip).
 *   { "kind": "price_chip", "ref": "U3", "quote"?: <POST /api/parts/quote answer, or its line>, "qty"?, "boards"? }
 * Without a quote it answers the item to quote ({ state: "ask", item }); qty is the part's BOM line count times
 * boards (1) unless given.
 */
nlohmann::json PriceChipJson( const BOARD* aBoard, const nlohmann::json& aRequest );

} // namespace ANALYSIS

#endif
