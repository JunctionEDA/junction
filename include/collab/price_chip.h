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
 * @file price_chip.h
 * The live price and stock chip on the selected part, in the board and the schematic editor (the web editor's
 * canvas chip, editor/price-chip.ts): unit price at the best distributor for the quantity the design needs, stock
 * across distributors and the supply risk as a coloured dot.  The chip's content is the shared core's
 * (VENDOR_BOM::PriceChip); the prices come from the server (POST /api/parts/quote), asked off the UI thread and
 * kept for the session.  View > Show Part Prices turns it off and on (kept in the settings of both editors).
 */

#ifndef PRICE_CHIP_H
#define PRICE_CHIP_H

#include <map>
#include <memory>
#include <string>

#include <collab/vendor_bom.h>
#include <eda_item.h>
#include <math/box2.h>
#include <nlohmann/json.hpp>

namespace KIGFX
{
class VIEW;
}


/// The chip as drawn: a constant on-screen size above the part's box.
class PRICE_CHIP_ITEM : public EDA_ITEM
{
public:
    PRICE_CHIP_ITEM() : EDA_ITEM( NOT_USED ) {}

    void Set( const BOX2I& aBox, const nlohmann::json& aChip )
    {
        m_box = aBox;
        m_chip = aChip;
    }

    const nlohmann::json& Chip() const { return m_chip; }

    const BOX2I ViewBBox() const override
    {
        BOX2I bbox;
        bbox.SetMaximum();
        return bbox;
    }

    std::vector<int> ViewGetLayers() const override;
    void             ViewDraw( int aLayer, KIGFX::VIEW* aView ) const override;
    bool             HitTest( const VECTOR2I&, int = 0 ) const override { return false; }
    wxString         GetClass() const override { return wxT( "PRICE_CHIP_ITEM" ); }

#if defined( DEBUG )
    void Show( int, std::ostream& ) const override {}
#endif

private:
    BOX2I          m_box;
    nlohmann::json m_chip;
};


/// One editor's chip: what is selected, the quote asked for it, the item on its view.
class PRICE_CHIP
{
public:
    PRICE_CHIP();
    ~PRICE_CHIP();

    /// Show the chip for one part (aBox in the view's units), asking for its price when it is not known yet.
    void Show( KIGFX::VIEW* aView, const wxString& aRef, const BOX2I& aBox, const VENDOR_BOM::FIELDS& aFields,
               double aQty );

    /// Take the chip off its view.
    void Hide();

    /// The view was rebuilt (a board or sheet reload drops overlay items): forget it without touching it.
    void Detach() { m_view = nullptr; }

    /// View > Show Part Prices.
    static bool Enabled();
    static void SetEnabled( bool aOn );

    /// The quote line asked for an item, kept for the session (shared by both editors).
    static std::map<std::string, nlohmann::json>& Cache();

private:
    void draw( const nlohmann::json& aChip );

    KIGFX::VIEW*                   m_view = nullptr;
    PRICE_CHIP_ITEM                m_item;
    std::shared_ptr<bool>          m_alive;
    wxString                       m_ref;
    BOX2I                          m_box;
    VENDOR_BOM::FIELDS             m_fields;
    double                         m_qty = 1;
    std::string                    m_pending;
};

#endif
