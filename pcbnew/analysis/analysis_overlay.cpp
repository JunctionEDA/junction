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

#include "analysis_overlay.h"

#include <algorithm>
#include <cmath>

#include <base_units.h>
#include <gal/graphics_abstraction_layer.h>
#include <view/view.h>

using KIGFX::COLOR4D;

static const int    BANDS = 24;
static const double ALPHA = 0.62;


ANALYSIS_OVERLAY::ANALYSIS_OVERLAY() :
        EDA_ITEM( NOT_USED )
{
}


void ANALYSIS_OVERLAY::Set( const ANALYSIS::LAYER_MAP& aMap, double aLo, double aHi, std::vector<STROKE> aStrokes,
                            std::vector<MARK> aMarks )
{
    m_map = aMap;
    m_lo = aLo;
    m_hi = aHi;
    m_strokes = std::move( aStrokes );
    m_marks = std::move( aMarks );
    m_pins.clear();
}


void ANALYSIS_OVERLAY::Clear()
{
    m_map = ANALYSIS::LAYER_MAP();
    m_strokes.clear();
    m_marks.clear();
    m_pins.clear();
    m_segs.clear();
    m_hasSel = false;
}


void ANALYSIS_OVERLAY::SetSelected( bool aHas, double x, double y )
{
    m_hasSel = aHas;
    m_selX = x;
    m_selY = y;
}


COLOR4D ANALYSIS_OVERLAY::ColourOf( double v, double lo, double hi, double aAlpha )
{
    double span = hi - lo;

    if( !( span > 0 ) )
        span = 1;

    int band = std::clamp( (int) std::floor( ( v - lo ) / span * BANDS ), 0, BANDS - 1 );
    unsigned char r, g, b;
    ANALYSIS::Ramp( ( band + 0.5 ) / BANDS, r, g, b );
    return COLOR4D( r / 255.0, g / 255.0, b / 255.0, aAlpha );
}


const BOX2I ANALYSIS_OVERLAY::ViewBBox() const
{
    // the map, its strokes and its marks (a box the view can index: a maximum box is not found again by every
    // backend's area query), with room for the marks' rings
    double x0 = INFINITY, y0 = INFINITY, x1 = -INFINITY, y1 = -INFINITY;

    auto grow = [&]( double x, double y )
    {
        x0 = std::min( x0, x );
        y0 = std::min( y0, y );
        x1 = std::max( x1, x );
        y1 = std::max( y1, y );
    };

    if( !m_map.v.empty() )
    {
        grow( m_map.x0, m_map.y0 );
        grow( m_map.x0 + m_map.nx * m_map.h, m_map.y0 + m_map.ny * m_map.h );
    }

    for( const STROKE& st : m_strokes )
    {
        grow( st.x1, st.y1 );
        grow( st.x2, st.y2 );
    }

    for( const MARK& mk : m_marks )
        grow( mk.x, mk.y );

    for( const PIN& pn : m_pins )
    {
        grow( pn.x - pn.r, pn.y - pn.r );
        grow( pn.x + pn.r, pn.y + pn.r );
    }

    for( const SEG& sg : m_segs )
    {
        grow( sg.x1, sg.y1 );
        grow( sg.x2, sg.y2 );
    }

    if( m_hasSel )
        grow( m_selX, m_selY );

    if( !( x1 >= x0 ) )
        return BOX2I();

    const double pad = 10;   // mm
    BOX2I bbox( VECTOR2I( pcbIUScale.mmToIU( x0 - pad ), pcbIUScale.mmToIU( y0 - pad ) ),
                VECTOR2L( pcbIUScale.mmToIU( x1 - x0 + 2 * pad ), pcbIUScale.mmToIU( y1 - y0 + 2 * pad ) ) );
    return bbox;
}


void ANALYSIS_OVERLAY::ViewDraw( int aLayer, KIGFX::VIEW* aView ) const
{
    if( IsEmpty() && !m_hasSel )
        return;

    KIGFX::GAL* gal = aView->GetGAL();
    auto        iu = []( double mm ) { return pcbIUScale.mmToIU( mm ); };

    KIGFX::GAL_SCOPED_ATTRS scoped( *gal, KIGFX::GAL_SCOPED_ATTRS::ALL_ATTRS );
    // on top of everything the board draws, as KIGFX::VIEW_OVERLAY does
    gal->SetLayerDepth( gal->GetMinDepth() );
    gal->SetIsStroke( false );
    gal->SetIsFill( true );

    // the cells, run-length per row in colour bands; a big map is drawn in blocks of k x k cells (the hottest of
    // each block), so it stays a few thousand rectangles
    const ANALYSIS::LAYER_MAP& mp = m_map;

    if( !mp.v.empty() )
    {
        const int k = std::max( 1, (int) std::ceil( std::max( mp.nx, mp.ny ) / 300.0 ) );

        for( int j = 0; j < mp.ny; j += k )
        {
            int    runBand = -1, runI0 = 0;
            double runV = 0;

            auto flush = [&]( int i )
            {
                if( runBand < 0 )
                    return;

                gal->SetFillColor( ColourOf( runV, m_lo, m_hi, ALPHA ) );
                gal->DrawRectangle( VECTOR2D( iu( mp.x0 + runI0 * mp.h ), iu( mp.y0 + j * mp.h ) ),
                                    VECTOR2D( iu( mp.x0 + i * mp.h ), iu( mp.y0 + std::min( mp.ny, j + k ) * mp.h ) ) );
                runBand = -1;
            };

            for( int i = 0; i < mp.nx; i += k )
            {
                double v = NAN;

                for( int dj = 0; dj < k && j + dj < mp.ny; dj++ )
                {
                    for( int di = 0; di < k && i + di < mp.nx; di++ )
                    {
                        float q = mp.v[( j + dj ) * mp.nx + i + di];

                        if( std::isfinite( q ) && !( q <= v ) )
                            v = q;
                    }
                }

                if( !std::isfinite( v ) )
                {
                    flush( i );
                    continue;
                }

                double span = m_hi - m_lo > 0 ? m_hi - m_lo : 1;
                int    band = std::clamp( (int) std::floor( ( v - m_lo ) / span * BANDS ), 0, BANDS - 1 );

                if( runBand >= 0 && runBand != band )
                    flush( i );

                if( runBand < 0 )
                {
                    runBand = band;
                    runI0 = i;
                    runV = v;
                }
            }

            flush( std::min( mp.nx, ( ( mp.nx + k - 1 ) / k ) * k ) );
        }
    }

    // the narrow tracks, coloured by their value
    gal->SetIsFill( false );
    gal->SetIsStroke( true );

    for( const STROKE& s : m_strokes )
    {
        gal->SetStrokeColor( ColourOf( s.v, m_lo, m_hi, 0.9 ) );
        gal->SetLineWidth( std::max( (double) iu( s.w ), 2.0 / gal->GetWorldScale() ) );
        gal->DrawLine( VECTOR2D( iu( s.x1 ), iu( s.y1 ) ), VECTOR2D( iu( s.x2 ), iu( s.y2 ) ) );
    }

    // marks: a ring of constant size on screen
    const double px = 1.0 / std::max( gal->GetWorldScale(), 1e-12 );
    gal->SetLineWidth( 2 * px );

    for( const MARK& mk : m_marks )
    {
        gal->SetStrokeColor( mk.alert ? COLOR4D( 1, 0.25, 0.25, 1 ) : COLOR4D( 1, 1, 1, 0.95 ) );
        gal->DrawCircle( VECTOR2D( iu( mk.x ), iu( mk.y ) ), 6 * px );
    }

    // check markers, sized in mm as the web editor draws them: a ring, crossed for a finding
    for( const PIN& pn : m_pins )
    {
        gal->SetStrokeColor( pn.colour );
        gal->SetLineWidth( std::max( (double) iu( pn.width ), 1.5 * px ) );
        gal->DrawCircle( VECTOR2D( iu( pn.x ), iu( pn.y ) ), iu( pn.r ) );

        if( pn.cross )
        {
            double c = pn.r * 0.6;
            gal->DrawLine( VECTOR2D( iu( pn.x - c ), iu( pn.y - c ) ), VECTOR2D( iu( pn.x + c ), iu( pn.y + c ) ) );
            gal->DrawLine( VECTOR2D( iu( pn.x + c ), iu( pn.y - c ) ), VECTOR2D( iu( pn.x - c ), iu( pn.y + c ) ) );
        }
    }

    for( const SEG& sg : m_segs )
    {
        gal->SetStrokeColor( sg.colour );
        gal->SetLineWidth( std::max( (double) iu( sg.width ), 1.5 * px ) );
        gal->DrawLine( VECTOR2D( iu( sg.x1 ), iu( sg.y1 ) ), VECTOR2D( iu( sg.x2 ), iu( sg.y2 ) ) );
    }

    gal->SetLineWidth( 2 * px );

    if( m_hasSel )
    {
        gal->SetStrokeColor( COLOR4D( 1, 0.85, 0.1, 1 ) );
        gal->SetLineWidth( 3 * px );
        gal->DrawCircle( VECTOR2D( iu( m_selX ), iu( m_selY ) ), 11 * px );
    }

}
