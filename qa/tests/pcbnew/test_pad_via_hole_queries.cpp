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

#include <qa_utils/wx_utils/unit_test_utils.h>
#include <pcbnew_utils/board_test_utils.h>
#include <board.h>
#include <board_design_settings.h>
#include <drc/drc_engine.h>
#include <drc/drc_item.h>
#include <drc/drc_rule.h>
#include <settings/settings_manager.h>
#include <set>
#include <footprint.h>
#include <pad.h>
#include <pcb_track.h>
#include <tuple>

BOOST_AUTO_TEST_CASE( PadViaHoleClearanceIsReportedOncePerLayer )
{
    for( bool noNet : { false, true } )
    {
        SETTINGS_MANAGER settings;
        std::unique_ptr<BOARD> board;
        KI_TEST::LoadBoard( settings, "pad_via_hole_queries", board );
        if( noNet )
        {
            board->Footprints().front()->Pads().front()->SetNetCode( 0 );
            board->Tracks().front()->SetNetCode( 0 );
            board->BuildConnectivity();
        }
        int holes = 0;
        std::set<std::tuple<KIID, KIID, int>> pairs;
        auto engine = board->GetDesignSettings().m_DRCEngine;
        engine->SetViolationHandler(
                [&]( const std::shared_ptr<DRC_ITEM>& item, const VECTOR2I&, int layer,
                     const std::function<void( PCB_MARKER* )>& )
                {
                    if( item->GetErrorCode() == DRCE_HOLE_CLEARANCE )
                    {
                        ++holes;
                        KIID a = item->GetMainItemID(), b = item->GetAuxItemID();
                        if( b < a )
                            std::swap( a, b );
                        BOOST_CHECK( pairs.emplace( a, b, layer ).second );
                    }
                } );
        engine->RunTests( EDA_UNITS::MM, true, false );
        BOOST_CHECK_EQUAL( holes, 2 );
    }
}
