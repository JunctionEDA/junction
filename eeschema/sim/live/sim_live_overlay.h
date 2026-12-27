/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU General Public License
 * as published by the Free Software Foundation; either version 2
 * of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

#pragma once

#include <vector>

#include <eda_item.h>
#include <layer_ids.h>
#include <math/box2.h>
#include <wx/arrstr.h>

#include "sim_live_engine.h"


/**
 * What the Simulate mode draws over the schematic: the current in each wire segment of the
 * hovered net (an arrow and a value, the stroke thicker for a larger current), dashed outlines
 * around parts whose model was estimated, and the readout next to the cursor.
 *
 * Drawn in KiCad's operating-point colours on the overlay layer; it holds no design data.
 */
class SIM_LIVE_OVERLAY : public EDA_ITEM
{
public:
    struct SEGMENT
    {
        SIM_LIVE_SEGMENT seg;
        wxString         label; ///< "1.20 mA", or "~1.20 mA" next to an estimated part
        bool             hovered = false;
    };

    /// A net's voltage, drawn at a point of one of its wires.
    struct TAG
    {
        VECTOR2I pos;
        wxString text;
    };

    SIM_LIVE_OVERLAY();

    void SetSegments( std::vector<SEGMENT> aSegments ) { m_segments = std::move( aSegments ); }
    void SetTags( std::vector<TAG> aTags ) { m_tags = std::move( aTags ); }
    void SetEstimatedOutlines( std::vector<BOX2I> aBoxes ) { m_estimated = std::move( aBoxes ); }

    /// The readout lines next to the cursor; empty hides it.
    void SetReadout( const VECTOR2I& aPos, const wxArrayString& aLines )
    {
        m_readoutPos = aPos;
        m_readout = aLines;

        // the stroke font draws a lone "~" as a dash, so "~3.10 V" would read as minus: show "≈"
        // ("~{" is KiCad's overbar markup in net names and stays)
        for( wxString& line : m_readout )
        {
            for( size_t i = 0; i < line.length(); ++i )
            {
                if( line[i] == '~' && ( i + 1 >= line.length() || line[i + 1] != '{' ) )
                    line[i] = wxUniChar( 0x2248 );
            }
        }
    }

    void ClearHover()
    {
        m_segments.clear();
        m_tags.clear();
        m_readout.clear();
    }

    void Clear()
    {
        ClearHover();
        m_estimated.clear();
    }

    const BOX2I      ViewBBox() const override;
    std::vector<int> ViewGetLayers() const override { return { LAYER_GP_OVERLAY }; }
    void             ViewDraw( int aLayer, KIGFX::VIEW* aView ) const override;
    bool             HitTest( const VECTOR2I&, int = 0 ) const override { return false; }
    wxString         GetClass() const override { return wxT( "SIM_LIVE_OVERLAY" ); }

#if defined( DEBUG )
    void Show( int, std::ostream& ) const override {}
#endif

private:
    std::vector<SEGMENT> m_segments;
    std::vector<TAG>     m_tags;
    std::vector<BOX2I>   m_estimated;
    VECTOR2I             m_readoutPos;
    wxArrayString        m_readout;
};
