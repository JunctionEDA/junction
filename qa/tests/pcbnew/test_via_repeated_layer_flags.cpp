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
#include <board.h>
#include <pcb_track.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>

BOOST_AUTO_TEST_CASE( ViaExplicitFalseResetsLayerFlags )
{
    const std::pair<wxString, UNCONNECTED_LAYER_MODE> cases[] = {
        { "(remove_unused_layers yes) (keep_end_layers yes) "
          "(remove_unused_layers no) (keep_end_layers no)", UNCONNECTED_LAYER_MODE::KEEP_ALL },
        { "(remove_unused_layers no) (keep_end_layers no) "
          "(remove_unused_layers yes) (keep_end_layers yes)",
          UNCONNECTED_LAYER_MODE::REMOVE_EXCEPT_START_AND_END },
        { "(remove_unused_layers yes) (keep_end_layers yes) (keep_end_layers no)",
          UNCONNECTED_LAYER_MODE::REMOVE_ALL },
        { "(remove_unused_layers yes) (remove_unused_layers no)", UNCONNECTED_LAYER_MODE::KEEP_ALL },
        { "(keep_end_layers no)", UNCONNECTED_LAYER_MODE::KEEP_ALL },
        { "(remove_unused_layers) (keep_end_layers)",
          UNCONNECTED_LAYER_MODE::REMOVE_EXCEPT_START_AND_END }
    };

    for( const auto& [flags, expected] : cases )
    {
        PCB_IO_KICAD_SEXPR plugin;
        const wxString input = R"((kicad_pcb (version 20241229) (generator "pcbnew")
            (general (thickness 1.6))
            (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
            (setup (pad_to_mask_clearance 0))
            (via (at 10 10) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") )"
                + flags + "))";
        std::unique_ptr<BOARD_ITEM> item( plugin.Parse( input ) );
        BOARD* board = dynamic_cast<BOARD*>( item.get() );
        BOOST_REQUIRE( board );
        BOOST_REQUIRE_EQUAL( board->Tracks().size(), 1u );
        PCB_VIA* via = dynamic_cast<PCB_VIA*>( board->Tracks().front() );
        BOOST_REQUIRE( via );
        BOOST_CHECK( via->Padstack().UnconnectedLayerMode() == expected );
    }
}
