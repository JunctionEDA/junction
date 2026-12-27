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

#include "sim_live_overlay.h"

#include <algorithm>
#include <cmath>

#include <base_units.h>
#include <font/font.h>
#include <gal/graphics_abstraction_layer.h>
#include <gal/painter.h>
#include <preview_items/preview_utils.h>
#include <view/view.h>

using KIGFX::COLOR4D;


SIM_LIVE_OVERLAY::SIM_LIVE_OVERLAY() :
        EDA_ITEM( NOT_USED )
{
}


const BOX2I SIM_LIVE_OVERLAY::ViewBBox() const
{
    BOX2I box;
    bool  first = true;

    auto grow = [&]( const BOX2I& aBox )
    {
        if( first )
            box = aBox;
        else
            box.Merge( aBox );

        first = false;
    };

    for( const SEGMENT& s : m_segments )
        grow( BOX2I::ByCorners( s.seg.start, s.seg.end ) );

    for( const BOX2I& b : m_estimated )
        grow( b );

    for( const TAG& t : m_tags )
        grow( BOX2I( t.pos, VECTOR2I( 0, 0 ) ) );

    if( !m_readout.IsEmpty() )
        grow( BOX2I( m_readoutPos, VECTOR2I( 0, 0 ) ) );

    if( first )
        return BOX2I( VECTOR2I( 0, 0 ), VECTOR2I( 0, 0 ) );

    // Room for labels and the readout, whose size is constant on screen.
    box.Inflate( schIUScale.mmToIU( 40 ) );
    return box;
}


void SIM_LIVE_OVERLAY::ViewDraw( int aLayer, KIGFX::VIEW* aView ) const
{
    KIGFX::GAL*             gal = aView->GetGAL();
    KIGFX::RENDER_SETTINGS* rs = aView->GetPainter()->GetSettings();
    KIFONT::FONT*           font = KIFONT::FONT::GetFont();

    KIGFX::GAL_SCOPED_ATTRS scoped( *gal, KIGFX::GAL_SCOPED_ATTRS::ALL_ATTRS );
    gal->SetLayerDepth( gal->GetMinDepth() );

    const double              px = 1.0 / gal->GetWorldScale(); // one screen pixel in IU
    const COLOR4D             currentColour = rs->GetLayerColor( LAYER_OP_CURRENTS );
    const COLOR4D             voltageColour = rs->GetLayerColor( LAYER_OP_VOLTAGES );
    KIGFX::PREVIEW::TEXT_DIMS dims = KIGFX::PREVIEW::GetConstantGlyphHeight( gal, -1 );

    auto drawText = [&]( const wxString& aText, const VECTOR2D& aPos, const COLOR4D& aColour, GR_TEXT_H_ALIGN_T aAlign )
    {
        TEXT_ATTRIBUTES attrs;
        attrs.m_Halign = aAlign;
        attrs.m_Valign = GR_TEXT_V_ALIGN_CENTER;
        attrs.m_Mirrored = gal->IsFlippedX();
        attrs.m_Size = dims.GlyphSize;

        // a shadow behind the text keeps it readable over wires, as KiCad's rulers do
        attrs.m_StrokeWidth = dims.StrokeWidth + 2 * dims.ShadowWidth;
        gal->SetStrokeColor( KIGFX::PREVIEW::GetShadowColor( aColour ) );
        font->Draw( gal, aText, aPos, attrs, KIFONT::METRICS::Default() );

        attrs.m_StrokeWidth = dims.StrokeWidth;
        gal->SetStrokeColor( aColour );
        font->Draw( gal, aText, aPos, attrs, KIFONT::METRICS::Default() );
    };

    gal->SetIsFill( false );
    gal->SetIsStroke( true );

    // Estimated parts: a dashed hairline around the body.
    gal->SetStrokeColor( voltageColour.WithAlpha( 0.8 ) );
    gal->SetLineWidth( px );

    auto dashedLine = [&]( const VECTOR2D& a, const VECTOR2D& b )
    {
        VECTOR2D d = b - a;
        double   len = d.EuclideanNorm();
        double   dash = 4 * px, gap = 3 * px;

        if( len <= 0 )
            return;

        VECTOR2D u = d / len;

        for( double t = 0; t < len; t += dash + gap )
            gal->DrawLine( a + u * t, a + u * std::min( t + dash, len ) );
    };

    for( const BOX2I& b : m_estimated )
    {
        BOX2I r = b;
        r.Inflate( KiROUND( 3 * px ) );
        VECTOR2D tl = r.GetOrigin(), br = r.GetEnd();
        VECTOR2D tr( br.x, tl.y ), bl( tl.x, br.y );

        dashedLine( tl, tr );
        dashedLine( tr, br );
        dashedLine( br, bl );
        dashedLine( bl, tl );
    }

    // Wire currents: thickness follows |I| relative to the largest on the net.
    double maxCurrent = 0.0;

    for( const SEGMENT& s : m_segments )
    {
        if( std::isfinite( s.seg.current ) )
            maxCurrent = std::max( maxCurrent, std::abs( s.seg.current ) );
    }

    for( const SEGMENT& s : m_segments )
    {
        VECTOR2D a = s.seg.start, b = s.seg.end;
        VECTOR2D d = b - a;
        double   len = d.EuclideanNorm();

        if( len <= 0 )
            continue;

        VECTOR2D u = d / len;
        VECTOR2D n( -u.y, u.x );
        bool     known = std::isfinite( s.seg.current );
        double   rel = ( known && maxCurrent > 0 ) ? std::abs( s.seg.current ) / maxCurrent : 0.0;
        double   width = ( 1.0 + 3.0 * rel ) * px;

        gal->SetStrokeColor( known ? currentColour : currentColour.WithAlpha( 0.45 ) );
        gal->SetLineWidth( width );
        gal->DrawLine( a + n * ( 3 * px ), b + n * ( 3 * px ) );

        int flow = s.seg.Flow();

        if( flow != 0 && len > 12 * px )
        {
            VECTOR2D dir = u * flow;
            VECTOR2D mid = ( a + b ) / 2 + n * ( 3 * px );
            VECTOR2D tip = mid + dir * ( 4 * px );
            VECTOR2D side( -dir.y, dir.x );

            gal->SetLineWidth( std::max( width, 1.5 * px ) );
            gal->DrawLine( tip, tip - dir * ( 6 * px ) + side * ( 4 * px ) );
            gal->DrawLine( tip, tip - dir * ( 6 * px ) - side * ( 4 * px ) );
        }

        if( !s.label.IsEmpty() && ( s.hovered || len > 60 * px ) )
        {
            VECTOR2D mid = ( a + b ) / 2 + n * ( 14 * px );
            drawText( s.label, mid, currentColour, GR_TEXT_H_ALIGN_CENTER );
        }
    }

    // Each net's voltage: a small filled tag just above a point of its wire, as the classic OP values
    if( !m_tags.empty() )
    {
        TEXT_ATTRIBUTES attrs;
        attrs.m_Halign = GR_TEXT_H_ALIGN_CENTER;
        attrs.m_Valign = GR_TEXT_V_ALIGN_CENTER;
        attrs.m_Mirrored = gal->IsFlippedX();
        attrs.m_Size = VECTOR2I( dims.GlyphSize.x * 0.75, dims.GlyphSize.y * 0.75 );
        attrs.m_StrokeWidth = std::max( 1, KiROUND( dims.StrokeWidth * 0.75 ) );

        for( const TAG& t : m_tags )
        {
            VECTOR2I ext = font->StringBoundaryLimits( t.text, attrs.m_Size, attrs.m_StrokeWidth, false, false,
                                                       KIFONT::METRICS::Default() );
            VECTOR2D c = VECTOR2D( t.pos ) + VECTOR2D( 0, -( ext.y / 2.0 + 4 * px ) );
            VECTOR2D half( ext.x / 2.0 + 3 * px, ext.y / 2.0 + 2 * px );

            // the box one step behind the text: at one depth OpenGL may draw either on top
            gal->SetLayerDepth( gal->GetMinDepth() + 0.1 );
            gal->SetIsFill( true );
            gal->SetIsStroke( false );
            gal->SetFillColor( voltageColour );
            gal->DrawRectangle( c - half, c + half );
            gal->SetLayerDepth( gal->GetMinDepth() );

            gal->SetIsFill( false );
            gal->SetIsStroke( true );
            gal->SetStrokeColor( KIGFX::PREVIEW::GetShadowColor( voltageColour ) );
            font->Draw( gal, t.text, c, attrs, KIFONT::METRICS::Default() );
        }
    }

    // The readout: a dark panel beside the pointer, as the plot's own readout, kept inside the view
    if( !m_readout.IsEmpty() )
    {
        TEXT_ATTRIBUTES attrs;
        attrs.m_Halign = gal->IsFlippedX() ? GR_TEXT_H_ALIGN_RIGHT : GR_TEXT_H_ALIGN_LEFT;
        attrs.m_Valign = GR_TEXT_V_ALIGN_CENTER;
        attrs.m_Mirrored = gal->IsFlippedX();
        attrs.m_Size = dims.GlyphSize;
        attrs.m_StrokeWidth = dims.StrokeWidth;

        double width = 0;

        for( const wxString& line : m_readout )
        {
            VECTOR2I ext = font->StringBoundaryLimits( line, attrs.m_Size, attrs.m_StrokeWidth, false, false,
                                                       KIFONT::METRICS::Default() );
            width = std::max( width, (double) ext.x );
        }

        const double pad = 6 * px;
        VECTOR2D     size( width + 2 * pad, dims.LinePitch * m_readout.size() + 2 * pad );
        VECTOR2D     origin = VECTOR2D( m_readoutPos ) + VECTOR2D( 16 * px, 16 * px );
        BOX2D        view = aView->GetViewport();

        if( origin.x + size.x > view.GetRight() )
            origin.x = m_readoutPos.x - 16 * px - size.x;

        if( origin.y + size.y > view.GetBottom() )
            origin.y = std::max( view.GetTop(), view.GetBottom() - size.y );

        gal->SetLayerDepth( gal->GetMinDepth() + 0.1 );
        gal->SetIsFill( true );
        gal->SetIsStroke( false );
        gal->SetFillColor( COLOR4D( 0.11, 0.11, 0.12, 0.94 ) );
        gal->DrawRectangle( origin, origin + size );
        gal->SetLayerDepth( gal->GetMinDepth() );

        gal->SetIsFill( false );
        gal->SetIsStroke( true );

        VECTOR2D pos( gal->IsFlippedX() ? origin.x + size.x - pad : origin.x + pad,
                      origin.y + pad + dims.LinePitch / 2.0 );

        for( size_t i = 0; i < m_readout.size(); ++i )
        {
            // the value line bright, the details a step dimmer
            gal->SetStrokeColor( i == 0 ? COLOR4D( 1, 1, 1, 1 ) : COLOR4D( 0.80, 0.80, 0.82, 1 ) );
            font->Draw( gal, m_readout[i], pos, attrs, KIFONT::METRICS::Default() );
            pos.y += dims.LinePitch;
        }
    }
}
