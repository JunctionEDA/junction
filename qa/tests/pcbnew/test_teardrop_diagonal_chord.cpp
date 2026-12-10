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
#include <board_commit.h>
#include <board_design_settings.h>
#include <footprint.h>
#include <pad.h>
#include <pcb_track.h>
#include <zone.h>
#include <settings/settings_manager.h>
#include <teardrop/teardrop.h>
#include <tool/tool_manager.h>
#include <trigo.h>

BOOST_AUTO_TEST_CASE( DiagonalTeardropEntriesUseTheActualPadChord )
{
    for( int scenario = 0; scenario < 3; ++scenario )
    {
        SETTINGS_MANAGER settings;
        std::unique_ptr<BOARD> board;
        KI_TEST::LoadBoard( settings, "teardrop_diagonal_chord", board );
        PAD* pad = board->Footprints().front()->Pads().front();
        pad->GetTeardropParams().m_Enabled = true;
        PCB_TRACK* track = board->Tracks().front();
        VECTOR2I start( 0, scenario == 2 ? 0 : 350000 );
        VECTOR2I end( 2000000, start.y );
        if( scenario != 0 )
        {
            RotatePoint( start, EDA_ANGLE( 45, DEGREES_T ) );
            RotatePoint( end, EDA_ANGLE( 45, DEGREES_T ) );
        }
        track->SetStart( start );
        track->SetEnd( end );
        board->BuildConnectivity();

        TOOL_MANAGER tools;
        tools.SetEnvironment( board.get(), nullptr, nullptr, nullptr, nullptr );
        auto dummy = new KI_TEST::DUMMY_TOOL();
        tools.RegisterTool( dummy );
        BOARD_COMMIT commit( dummy );
        TEARDROP_MANAGER manager( board.get(), &tools );
        manager.UpdateTeardrops( commit, nullptr, nullptr, true );
        if( !commit.Empty() )
            commit.Push( "Add teardrops", SKIP_UNDO | SKIP_SET_DIRTY );

        size_t count = 0;
        for( ZONE* zone : board->Zones() )
            count += zone->IsTeardropArea();
        BOOST_CHECK_EQUAL( count, scenario == 2 ? 1u : 0u );
    }
}
