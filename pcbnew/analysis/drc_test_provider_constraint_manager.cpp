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

/*
    The Constraint Manager's own checks (constraint_model.h CmMarkers): match groups with a net chain, a named
    target or a fixed value, a pair's phase when the pair is also in a group, and the current a copper must carry.
    Everything else the Constraint Manager sets is a plain KiCad rule and is checked by KiCad's own providers.

    Errors generated:
    - DRCE_SKEW_OUT_OF_RANGE
    - DRCE_TRACK_WIDTH
    - DRCE_GENERIC_WARNING
*/

#include <board.h>
#include <drc/drc_engine.h>
#include <drc/drc_item.h>
#include <drc/drc_test_provider.h>
#include <wx/ffile.h>
#include <wx/filename.h>

#include "constraint_model.h"


class DRC_TEST_PROVIDER_CONSTRAINT_MANAGER : public DRC_TEST_PROVIDER
{
public:
    DRC_TEST_PROVIDER_CONSTRAINT_MANAGER() = default;
    ~DRC_TEST_PROVIDER_CONSTRAINT_MANAGER() override = default;

    bool Run() override;

    const wxString GetName() const override { return wxT( "constraint_manager" ); };
};


bool DRC_TEST_PROVIDER_CONSTRAINT_MANAGER::Run()
{
    BOARD*   board = m_drcEngine->GetBoard();
    wxString path = board ? board->GetDesignRulesPath() : wxString();

    if( path.IsEmpty() || !wxFileName::FileExists( path ) )
        return true;

    wxFFile  f( path, wxS( "rb" ) );
    wxString text;

    if( !f.IsOpened() || !f.ReadAll( &text, wxConvUTF8 ) )
        return true;

    ANALYSIS::CM::MODEL model = ANALYSIS::CM::ReadModel( std::string( text.ToUTF8() ) );

    if( model.objects.empty() && model.groups.empty() )
    {
        REPORT_AUX( wxT( "No Constraint Manager model. Tests not run." ) );
        return true;
    }

    if( !reportPhase( _( "Checking match groups and currents..." ) ) )
        return false;

    for( const ANALYSIS::CM::HIT& h : ANALYSIS::CM::CmMarkers( board, model ) )
    {
        int code = h.code == "skew_out_of_range" ? DRCE_SKEW_OUT_OF_RANGE
                   : h.code == "track_width"     ? DRCE_TRACK_WIDTH
                                                 : DRCE_GENERIC_WARNING;

        if( m_drcEngine->IsErrorLimitExceeded( code ) )
            continue;

        std::shared_ptr<DRC_ITEM> item = DRC_ITEM::Create( code );
        item->SetErrorMessage( wxString::FromUTF8( h.text ) );

        std::vector<KIID> ids;

        for( const std::string& id : h.ids )
            ids.emplace_back( id );

        item->SetItems( ids );

        PCB_LAYER_ID layer = h.layer.empty() ? F_Cu : board->GetLayerID( wxString::FromUTF8( h.layer ) );
        reportViolation( item, VECTOR2I( KiROUND( h.x * 1e6 ), KiROUND( h.y * 1e6 ) ),
                         layer == UNDEFINED_LAYER ? F_Cu : layer );
    }

    return true;
}


namespace detail
{
static DRC_REGISTER_TEST_PROVIDER<DRC_TEST_PROVIDER_CONSTRAINT_MANAGER> dummy;
}
