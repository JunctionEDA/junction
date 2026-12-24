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
 * @file analysis_overlay.h
 * A board analysis's map drawn over the board in the canvas, as the web editor draws it: one copper layer's cells
 * coloured blue to red over the range of the whole result, the narrow tracks as coloured strokes, and markers (loads,
 * hot parts, the selected row) as rings.  Drawn on the GAL overlay layer, half see-through, so the board shows under it.
 */

#ifndef ANALYSIS_OVERLAY_H
#define ANALYSIS_OVERLAY_H

#include <eda_item.h>
#include <gal/color4d.h>
#include <layer_ids.h>

#include "board_physics.h"

namespace KIGFX
{
class VIEW;
}

class ANALYSIS_OVERLAY : public EDA_ITEM
{
public:
    struct STROKE
    {
        double x1, y1, x2, y2, w, v;   ///< mm, and the value that colours it
    };

    struct MARK
    {
        double x, y;
        bool   alert = false;
    };

    /// A marker of a check (signal integrity): a ring of radius r mm, crossed or not, in its own colour.
    struct PIN
    {
        double         x, y, r, width;   ///< mm
        KIGFX::COLOR4D colour;
        bool           cross = false;
    };

    /// A line in its own colour (the EM dialog's simulated region and ports), width in mm (0: a hairline).
    struct SEG
    {
        double         x1, y1, x2, y2, width;
        KIGFX::COLOR4D colour;
    };

    ANALYSIS_OVERLAY();

    /// Markers drawn over the board without a map (replaced by Set() and Clear()).
    void SetPins( std::vector<PIN> aPins, std::vector<SEG> aSegs = {} )
    {
        m_pins = std::move( aPins );
        m_segs = std::move( aSegs );
    }

    /// What to draw: aMap's cells (NaN where empty) coloured over lo..hi, the strokes and the marks.
    void Set( const ANALYSIS::LAYER_MAP& aMap, double aLo, double aHi, std::vector<STROKE> aStrokes,
              std::vector<MARK> aMarks );
    void Clear();
    void SetSelected( bool aHas, double x = 0, double y = 0 );
    bool IsEmpty() const { return m_map.v.empty() && m_strokes.empty() && m_pins.empty() && m_segs.empty(); }

    const BOX2I ViewBBox() const override;
    std::vector<int> ViewGetLayers() const override { return { LAYER_GP_OVERLAY }; }
    void ViewDraw( int aLayer, KIGFX::VIEW* aView ) const override;
    bool HitTest( const VECTOR2I&, int = 0 ) const override { return false; }
    wxString GetClass() const override { return wxT( "ANALYSIS_OVERLAY" ); }

#if defined( DEBUG )
    void Show( int, std::ostream& ) const override {}
#endif

    /// The colour of a value over lo..hi, in the web editor's 24 bands.
    static KIGFX::COLOR4D ColourOf( double v, double lo, double hi, double aAlpha );

private:
    ANALYSIS::LAYER_MAP m_map;
    double              m_lo = 0, m_hi = 1;
    std::vector<STROKE> m_strokes;
    std::vector<MARK>   m_marks;
    std::vector<PIN>    m_pins;
    std::vector<SEG>    m_segs;
    bool                m_hasSel = false;
    double              m_selX = 0, m_selY = 0;
};

#endif
