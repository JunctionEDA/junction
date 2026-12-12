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

#include <collab/price_chip.h>

#include <thread>

#include <collab/collab_auth.h>
#include <collab/collab_vendor_parts.h>
#include <collab/collab_rest.h>
#include <collab/collab_session.h>
#include <font/font.h>
#include <font/text_attributes.h>
#include <gal/graphics_abstraction_layer.h>
#include <layer_ids.h>
#include <math/util.h>
#include <view/view.h>
#include <wx/app.h>
#include <wx/config.h>

using json = nlohmann::json;


std::vector<int> PRICE_CHIP_ITEM::ViewGetLayers() const
{
    return { LAYER_GP_OVERLAY };
}


void PRICE_CHIP_ITEM::ViewDraw( int aLayer, KIGFX::VIEW* aView ) const
{
    KIGFX::GAL*  gal = aView->GetGAL();
    const double scale = gal->GetWorldScale();

    if( scale <= 0.0 || !m_chip.is_object() )
        return;

    // world units per screen pixel: the chip keeps its size whatever the zoom (as the peers' name tags)
    const double w = 1.0 / scale;
    const double textH = 12.0 * w;
    const double pad = 4.0 * w;
    const double dot = 4.0 * w;

    wxString text = wxString::FromUTF8( m_chip.value( "text", std::string() ) );

    if( text.IsEmpty() )
        return;

    std::string    level = m_chip.value( "level", std::string( "none" ) );
    KIGFX::COLOR4D dotColor = level == "low"      ? KIGFX::COLOR4D( 0.24, 0.72, 0.42, 1.0 )
                              : level == "medium" ? KIGFX::COLOR4D( 0.93, 0.66, 0.18, 1.0 )
                              : level == "none"   ? KIGFX::COLOR4D( 0.55, 0.55, 0.58, 1.0 )
                                                  : KIGFX::COLOR4D( 0.89, 0.29, 0.27, 1.0 );

    KIFONT::FONT*   font = KIFONT::FONT::GetFont();
    TEXT_ATTRIBUTES attrs;
    attrs.m_Size = VECTOR2I( KiROUND( textH ), KiROUND( textH ) );
    attrs.m_StrokeWidth = KiROUND( 0.14 * textH );
    attrs.m_Halign = GR_TEXT_H_ALIGN_LEFT;
    attrs.m_Valign = GR_TEXT_V_ALIGN_CENTER;

    const VECTOR2I extents = font->StringBoundaryLimits( text, attrs.m_Size, attrs.m_StrokeWidth, false, false,
                                                         KIFONT::METRICS::Default() );

    // above the part's top right corner, as the web editor puts it
    const double   width = extents.x + 3.0 * pad + 2.0 * dot;
    const double   height = textH + 2.0 * pad;
    const VECTOR2D origin( m_box.GetRight() - width, m_box.GetTop() - height - 4.0 * w );
    const VECTOR2D end = origin + VECTOR2D( width, height );

    gal->SetIsFill( true );
    gal->SetIsStroke( true );
    gal->SetFillColor( KIGFX::COLOR4D( 0.07, 0.07, 0.08, 0.92 ) );
    gal->SetStrokeColor( KIGFX::COLOR4D( 1.0, 1.0, 1.0, 0.25 ) );
    gal->SetLineWidth( static_cast<float>( 1.0 * w ) );
    gal->DrawRectangle( origin, end );

    gal->SetIsStroke( false );
    gal->SetFillColor( dotColor );
    gal->DrawCircle( VECTOR2D( origin.x + pad + dot, ( origin.y + end.y ) / 2.0 ), dot );

    gal->SetIsFill( false );
    gal->SetIsStroke( true );
    gal->SetStrokeColor( KIGFX::COLOR4D( 1.0, 1.0, 1.0, 1.0 ) );
    gal->SetLineWidth( static_cast<float>( attrs.m_StrokeWidth ) );

    {
        // the fill was drawn at this depth: step closer so the text is not hidden behind it
        KIGFX::GAL_SCOPED_ATTRS depthScope( *gal, KIGFX::GAL_SCOPED_ATTRS::LAYER_DEPTH );
        gal->AdvanceDepth();
        font->Draw( gal, text, VECTOR2I( KiROUND( origin.x + 2.0 * pad + 2.0 * dot ), KiROUND( ( origin.y + end.y ) / 2.0 ) ),
                    attrs, KIFONT::METRICS::Default() );
    }
}


PRICE_CHIP::PRICE_CHIP() : m_alive( std::make_shared<bool>( true ) )
{
}


PRICE_CHIP::~PRICE_CHIP()
{
    *m_alive = false;
}


std::map<std::string, json>& PRICE_CHIP::Cache()
{
    return COLLAB_VENDOR_PARTS::QuoteCache();
}


bool PRICE_CHIP::Enabled()
{
    bool on = true;

    if( wxConfigBase* cfg = wxConfigBase::Get() )
        cfg->Read( wxS( "Junction/ShowPartPrices" ), &on, true );

    return on;
}


void PRICE_CHIP::SetEnabled( bool aOn )
{
    if( wxConfigBase* cfg = wxConfigBase::Get() )
    {
        cfg->Write( wxS( "Junction/ShowPartPrices" ), aOn );
        cfg->Flush();
    }
}


void PRICE_CHIP::Hide()
{
    if( m_view )
    {
        m_view->Remove( &m_item );
        m_view = nullptr;
    }

    m_ref.clear();
    m_pending.clear();
}


void PRICE_CHIP::draw( const json& aChip )
{
    if( !m_view )
        return;

    m_item.Set( m_box, aChip );
    m_view->Remove( &m_item );
    m_view->Add( &m_item );
    m_view->Update( &m_item );
}


void PRICE_CHIP::Show( KIGFX::VIEW* aView, const wxString& aRef, const BOX2I& aBox, const VENDOR_BOM::FIELDS& aFields,
                       double aQty )
{
    const wxString server = COLLAB_SESSION::ServerUrl();
    const wxString token = COLLAB_AUTH::StoredToken( server );

    if( !aView || !Enabled() || token.IsEmpty() )
    {
        Hide();
        return;
    }

    if( m_view && m_view != aView )
        Hide();

    m_view = aView;
    m_ref = aRef;
    m_box = aBox;
    m_fields = aFields;
    m_qty = aQty;

    json first = VENDOR_BOM::PriceChip( aFields, json(), aQty );

    if( first.value( "state", std::string() ) != "ask" )
    {
        draw( first );
        return;
    }

    std::string key = first["item"].dump();

    if( auto it = Cache().find( key ); it != Cache().end() )
    {
        draw( VENDOR_BOM::PriceChip( aFields, it->second, aQty ) );
        return;
    }

    draw( first );

    if( m_pending == key )
        return;

    m_pending = key;

    std::shared_ptr<bool> alive = m_alive;
    json                  body = { { "items", json::array( { first["item"] } ) } };

    std::thread(
            [this, alive, key, body, server, token]()
            {
                std::optional<json> r = COLLAB_REST::CallJson( server, token, wxS( "POST" ), wxS( "/api/parts/quote" ), &body );
                json                line = r && r->contains( "lines" ) && !( *r )["lines"].empty() ? ( *r )["lines"][0]
                                                                                                    : json( { { "offers", json::array() } } );
                bool                ok = r.has_value();

                if( !wxTheApp )
                    return;

                wxTheApp->CallAfter(
                        [this, alive, key, line, ok]()
                        {
                            if( !*alive )
                                return;

                            if( ok )
                                Cache()[key] = line;

                            if( m_pending != key )
                                return;

                            m_pending.clear();

                            if( !ok )
                            {
                                draw( { { "text", "Price unavailable" }, { "level", "none" } } );
                                return;
                            }

                            draw( VENDOR_BOM::PriceChip( m_fields, line, m_qty ) );
                        } );
            } )
            .detach();
}
