/*
 * This program source code file is part of Junction, based on KiCad.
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

#ifndef COLLAB_SELECTION_H
#define COLLAB_SELECTION_H

#include <set>
#include <string>
#include <vector>

#include <eda_item.h>
#include <kiid.h>
#include <nlohmann/json.hpp>
#include <tool/actions.h>
#include <tool/selection.h>
#include <tool/selection_tool.h>
#include <tool/tool_manager.h>

namespace COLLAB_SELECTION
{

/**
 * Drop from the selection every selected child (a symbol's field, a footprint's pad or
 * field, a table's cell) whose parent a remote change is about to replace or remove.
 *
 * A replace swaps the parent's children into the parsed copy and frees them with it, and
 * a removal frees them with the parent, but a commit only deselects items that are
 * selected themselves.  Left behind, the selection hit-tested and drew freed memory: the
 * crash on the next mouse move or repaint after a collaborator's edit.
 */
template <typename SEL_TOOL>
inline void DropChildrenOfReplaced( TOOL_MANAGER* aToolMgr, const nlohmann::json& aChanges,
                                    const std::vector<const nlohmann::json*>& aMore = {} )
{
    SEL_TOOL* selTool = aToolMgr ? aToolMgr->GetTool<SEL_TOOL>() : nullptr;

    if( !selTool || selTool->GetSelection().Empty() )
        return;

    std::set<KIID> replaced;

    auto scan = [&]( const nlohmann::json& aList )
    {
        if( !aList.is_array() )
            return;

        for( const nlohmann::json& change : aList )
        {
            if( !change.is_object() )
                continue;

            auto idIt = change.find( "id" );
            auto kindIt = change.find( "kind" );
            auto sexprIt = change.find( "sexpr" );

            if( idIt == change.end() || !idIt->is_string() )
                continue;

            const bool removed = kindIt != change.end() && kindIt->is_string()
                                 && kindIt->get<std::string>() == "REMOVED";
            const bool swapped = sexprIt != change.end() && sexprIt->is_string()
                                 && !sexprIt->get<std::string>().empty();

            if( removed || swapped )
                replaced.insert( KIID( wxString::FromUTF8( idIt->get<std::string>() ) ) );
        }
    };

    scan( aChanges );

    for( const nlohmann::json* list : aMore )
    {
        if( list )
            scan( *list );
    }

    if( replaced.empty() )
        return;

    std::vector<EDA_ITEM*> drop;

    for( EDA_ITEM* item : selTool->GetSelection() )
    {
        int depth = 0;

        for( EDA_ITEM* parent = item ? item->GetParent() : nullptr; parent && depth < 64;
             parent = parent->GetParent(), ++depth )
        {
            if( replaced.count( parent->m_Uuid ) )
            {
                drop.push_back( item );
                break;
            }
        }
    }

    for( EDA_ITEM* item : drop )
        selTool->RemoveItemFromSel( item, true /* quiet */ );

    if( !drop.empty() )
        aToolMgr->PostEvent( EVENTS::UnselectedEvent );
}

} // namespace COLLAB_SELECTION

#endif // COLLAB_SELECTION_H
