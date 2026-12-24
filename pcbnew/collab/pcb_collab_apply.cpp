/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers, see AUTHORS.txt for contributors.
 *
 * This program is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation; either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */


// The item-level half of board collaboration: writing one item as a wire fragment and applying one
// wire change to a BOARD.  It needs no frame, tool manager or session, so the same source builds into
// the desktop app and into the wasm engine the web editor runs (pcbnew/wasm_engine).

#include "pcb_collab_sync.h"
#include "pcb_collab_internal.h"

#include <board.h>
#include <board_commit.h>
#include <board_connected_item.h>
#include <commit.h>
#include <connectivity/connectivity_data.h>
#include <diff_merge/kicad_diff_types.h>
#include <diff_merge/property_diff.h>
#include <footprint.h>
#include <pcb_group.h>
#include <ki_exception.h>
#include <netinfo.h>
#include <algorithm>
#include <functional>
#include <map>

#include <pad.h>
#include <pcb_io/kicad_sexpr/pcb_io_kicad_sexpr.h>
#include <pcb_view.h>
#include <richio.h>
#include <zone.h>
#include <page_info.h>
#include <title_block.h>
#include <tool/tool_manager.h>
#include <tools/pcb_selection_tool.h>
#include <collab/collab_selection.h>

#include <wx/log.h>
#include <wx/utils.h>

using namespace KICAD_DIFF;
using namespace PCB_COLLAB_INTERNAL;


namespace
{



/// PCB_IO_KICAD_SEXPR with the output bound to an in-memory formatter (the
/// CLIPBOARD_IO pattern), using the full-fidelity board control flags so UUIDs
/// and net assignments survive — the actual clipboard path scrubs both.
class COLLAB_PCB_IO : public PCB_IO_KICAD_SEXPR
{
public:
    COLLAB_PCB_IO() : PCB_IO_KICAD_SEXPR() { m_out = &m_stringFormatter; }

    std::string FormatItem( const BOARD_ITEM* aItem )
    {
        // Everything travels wrapped in a board document, exactly like the
        // clipboard: the parser accepts only kicad_pcb or footprint at top level,
        // and a bare footprint would lack the (version) header, sending the
        // parser down its legacy-format branches.
        m_stringFormatter.Print( "(kicad_pcb (version %d) (generator \"pcbnew\")",
                                 SEXPR_BOARD_FILE_VERSION );
        Format( aItem );
        m_stringFormatter.Print( ")" );

        return m_stringFormatter.GetString();
    }

private:
    STRING_FORMATTER m_stringFormatter;
};


/// Parse a single-item s-expression fragment (bare footprint, or an item wrapped
/// in a kicad_pcb document).  UUIDs are preserved.  Returns nullptr on failure.
BOARD_ITEM* parseItemSexpr( const std::string& aSexpr, const KIID& aExpectedId )
{
    PCB_IO_KICAD_SEXPR io;
    BOARD_ITEM*        parsed = nullptr;

    try
    {
        parsed = io.Parse( wxString::FromUTF8( aSexpr ) );
    }
    catch( const IO_ERROR& ioe )
    {
        wxLogTrace( traceCollab, wxS( "parseItemSexpr: parse failed: %s" ), ioe.What() );

        if( wxGetEnv( wxS( "KICAD_LOG_TO_STDERR" ), nullptr ) )
        {
            fprintf( stderr, "COLLAB parseItemSexpr failed: %s\n",
                     ioe.What().ToStdString( wxConvUTF8 ).c_str() );
        }

        return nullptr;
    }
    catch( ... )
    {
        wxLogTrace( traceCollab, wxS( "parseItemSexpr: parse failed" ) );
        return nullptr;
    }

    if( !parsed )
        return nullptr;

    if( parsed->Type() != PCB_T )
        return parsed;      // a bare footprint

    // Wrapped: pull our item out of the temporary parse board.
    std::unique_ptr<BOARD> temp( static_cast<BOARD*>( parsed ) );

    BOARD_ITEM* found = temp->ResolveItem( aExpectedId, true );

    // A parsed group's resolved members (nested fragments) point into the
    // temp board; membership is rebuilt from the wire's uuid list instead.
    if( PCB_GROUP* group = dynamic_cast<PCB_GROUP*>( found ) )
        group->RemoveAll();

    if( !found || found->GetParent() != temp.get() )
    {
        wxLogTrace( traceCollab, wxS( "parseItemSexpr: %s not in parsed fragment" ),
                    aExpectedId.AsString() );
        return nullptr;
    }

    temp->Remove( found );

    // Everything resolved against the parse board dies with it: net pointers
    // (the caller re-resolves by name) and the static component class.
    if( BOARD_CONNECTED_ITEM* conn = dynamic_cast<BOARD_CONNECTED_ITEM*>( found ) )
        conn->SetNet( NETINFO_LIST::OrphanedItem() );

    if( FOOTPRINT* footprint = dynamic_cast<FOOTPRINT*>( found ) )
    {
        footprint->RunOnChildren(
                []( BOARD_ITEM* aChild )
                {
                    if( BOARD_CONNECTED_ITEM* conn = dynamic_cast<BOARD_CONNECTED_ITEM*>( aChild ) )
                        conn->SetNet( NETINFO_LIST::OrphanedItem() );
                },
                RECURSE_MODE::RECURSE );

        footprint->SetStaticComponentClass( nullptr );
    }

    found->SetParent( nullptr );

    return found;
}


/// A fragment's net reference is a bare net *number* from the sender's board;
/// re-resolve by name against the receiving board (identical for same-origin
/// boards, but names are the durable identity).  SetNet() is used directly so
/// this works whether or not the item is attached to the board yet.
void resolveNetByName( BOARD* aBoard, BOARD_ITEM* aItem, const nlohmann::json& aChange )
{
    if( !aChange.contains( "netName" ) || !aChange[ "netName" ].is_string() )
        return;

    BOARD_CONNECTED_ITEM* conn = dynamic_cast<BOARD_CONNECTED_ITEM*>( aItem );

    if( !conn )
        return;

    wxString name = wxString::FromUTF8( aChange[ "netName" ].get<std::string>() );

    if( NETINFO_ITEM* net = aBoard->FindNet( name ) )
        conn->SetNet( net );
    else
        conn->SetNet( NETINFO_LIST::OrphanedItem() );
}


/// The live footprint's pad nets, by pad number, taken before a swap replaces it.
std::map<wxString, wxString> capturePadNets( const BOARD_ITEM* aItem )
{
    std::map<wxString, wxString> out;
    const FOOTPRINT* footprint = dynamic_cast<const FOOTPRINT*>( aItem );

    if( !footprint )
        return out;

    for( const PAD* pad : footprint->Pads() )
    {
        if( pad->GetNetCode() > 0 )
            out[ pad->GetNumber() ] = pad->GetNetname();
    }

    return out;
}


/// Put back the nets of pads the incoming change said nothing about.
///
/// A fragment's pad nets are numbers from the sender's board and are dropped by the parse (it
/// runs with no board attached), so a change that carries no "padNets" is silent about nets —
/// not an instruction to clear them.  Reading it as one wipes the ratsnest of every pad of the
/// footprint and makes DRC report them unconnected, permanently once the board is saved.
void restorePadNets( BOARD* aBoard, FOOTPRINT* aFootprint, const nlohmann::json& aChange,
                     const std::map<wxString, wxString>& aPrevious )
{
    const nlohmann::json* sent = nullptr;

    if( aChange.contains( "padNets" ) && aChange[ "padNets" ].is_object() )
        sent = &aChange[ "padNets" ];

    for( PAD* pad : aFootprint->Pads() )
    {
        if( pad->GetNetCode() > 0 )
            continue;   // the author named this one

        std::string number = pad->GetNumber().ToStdString( wxConvUTF8 );

        if( sent && sent->contains( number ) )
            continue;   // deliberately cleared by the author

        auto it = aPrevious.find( pad->GetNumber() );

        if( it == aPrevious.end() )
            continue;

        if( NETINFO_ITEM* net = aBoard->FindNet( it->second ) )
            pad->SetNet( net );
    }
}


/// Re-point a footprint's pad nets at the receiving board using the pad-number ->
/// net-name map the author sent (a parsed footprint's pads arrive orphaned).
void applyPadNets( BOARD* aBoard, FOOTPRINT* aFootprint, const nlohmann::json& aChange )
{
    if( !aChange.contains( "padNets" ) || !aChange[ "padNets" ].is_object() )
        return;

    const nlohmann::json& padNets = aChange[ "padNets" ];

    for( PAD* pad : aFootprint->Pads() )
    {
        std::string number = pad->GetNumber().ToStdString( wxConvUTF8 );

        if( !padNets.contains( number ) || !padNets[ number ].is_string() )
            continue;

        wxString name = wxString::FromUTF8( padNets[ number ].get<std::string>() );

        if( NETINFO_ITEM* net = aBoard->FindNet( name ) )
            pad->SetNet( net );
        else
            pad->SetNet( NETINFO_LIST::OrphanedItem() );
    }
}
} // anonymous namespace


std::string PCB_COLLAB::FormatItemSexpr( const BOARD_ITEM* aItem )
{
    wxCHECK( aItem, std::string() );

    COLLAB_PCB_IO io;

    try
    {
        // A zone travels whole, fill included.  The fill is part of the document: it is
        // what gets plotted, and a client that cannot fill for itself (the web editor)
        // has no other way to show it.  Stripping it meant every remote zone edit
        // arrived unfilled and each desktop client had to refill by hand to see copper.
        return io.FormatItem( aItem );
    }
    catch( const IO_ERROR& ioe )
    {
        wxLogTrace( traceCollab, wxS( "FormatItemSexpr failed: %s" ), ioe.What() );
        return std::string();
    }
}



nlohmann::json PCB_COLLAB::WholeItemChange( const BOARD_ITEM* aItem, const char* aKind )
{
    nlohmann::json wire = { { "id", aItem->m_Uuid.AsStdString() },
                            { "kind", aKind },
                            { "typeName", std::string( aItem->GetClass().ToUTF8() ) } };

    if( std::string( aKind ) == "REMOVED" )
        return wire;

    wire["sexpr"] = FormatItemSexpr( aItem );

    // Nets travel by name: the fragment only carries the sender's net number.
    if( const BOARD_CONNECTED_ITEM* conn = dynamic_cast<const BOARD_CONNECTED_ITEM*>( aItem ) )
        wire["netName"] = conn->GetNetname().ToStdString( wxConvUTF8 );

    if( aItem->Type() == PCB_FOOTPRINT_T )
    {
        nlohmann::json padNets = nlohmann::json::object();

        for( PAD* pad : static_cast<const FOOTPRINT*>( aItem )->Pads() )
            padNets[pad->GetNumber().ToStdString( wxConvUTF8 )] = pad->GetNetname().ToStdString( wxConvUTF8 );

        wire["padNets"] = std::move( padNets );
    }

    if( const PCB_GROUP* group = dynamic_cast<const PCB_GROUP*>( aItem ) )
    {
        nlohmann::json members = nlohmann::json::array();

        for( EDA_ITEM* member : group->GetItems() )
            members.push_back( member->m_Uuid.AsStdString() );

        wire["groupMembers"] = std::move( members );
    }

    return wire;
}

namespace
{

/// The entry staging aItem for the change type aType (CHT_ADD/CHT_REMOVE/CHT_MODIFY), or
/// nullptr.
const COMMIT::COMMIT_LINE* stagedEntry( const BOARD_COMMIT& aCommit, const EDA_ITEM* aItem,
                                        int aType )
{
    for( const COMMIT::COMMIT_LINE& entry : aCommit.GetEntries() )
    {
        if( entry.m_item == aItem && ( entry.m_type & CHT_TYPE ) == aType )
            return &entry;
    }

    return nullptr;
}


/// Whether @p aItem is staged for removal in @p aCommit.
bool stagedRemovalOf( const BOARD_COMMIT& aCommit, const EDA_ITEM* aItem )
{
    for( const COMMIT::COMMIT_LINE& entry : aCommit.GetEntries() )
    {
        if( entry.m_item == aItem && ( entry.m_type & CHT_TYPE ) == CHT_REMOVE )
            return true;
    }

    return false;
}


/// The entry staging the add of an item with KIID aId, or nullptr.
const COMMIT::COMMIT_LINE* stagedAddOf( const BOARD_COMMIT& aCommit, const KIID& aId )
{
    for( const COMMIT::COMMIT_LINE& entry : aCommit.GetEntries() )
    {
        if( ( entry.m_type & CHT_TYPE ) == CHT_ADD && entry.m_item
            && entry.m_item->m_Uuid == aId )
        {
            return &entry;
        }
    }

    return nullptr;
}

} // namespace


const char* const PCB_COLLAB::DOC_PROPS_ID = "00000000-0000-0000-0000-0000000d0c00";


bool PCB_COLLAB::IsDocPropsChange( const nlohmann::json& aChange )
{
    return aChange.is_object() && aChange.contains( "docProps" )
           && aChange[ "docProps" ].is_object();
}


nlohmann::json PCB_COLLAB::DocPropsOf( const PAGE_INFO& aPage, const TITLE_BLOCK& aTitleBlock )
{
    STRING_FORMATTER paper;
    STRING_FORMATTER titleBlock;

    aPage.Format( &paper );
    aTitleBlock.Format( &titleBlock );

    return { { "paper", paper.GetString() }, { "titleBlock", titleBlock.GetString() } };
}


nlohmann::json PCB_COLLAB::DocPropsChange( const nlohmann::json& aDocProps )
{
    return { { "id", DOC_PROPS_ID }, { "kind", "MODIFIED" }, { "typeName", "PAGE_SETTINGS" },
             { "docProps", aDocProps } };
}


bool PCB_COLLAB::ReadDocProps( const nlohmann::json& aDocProps, PAGE_INFO& aPage,
                               TITLE_BLOCK& aTitleBlock )
{
    if( !aDocProps.is_object() )
        return false;

    const std::string paper = aDocProps.value( "paper", "" );
    const bool hasTitleBlock = aDocProps.contains( "titleBlock" )
                               && aDocProps[ "titleBlock" ].is_string();

    if( paper.empty() && !hasTitleBlock )
        return false;

    // The board file's own parser reads both, from a document holding nothing else.
    std::string text = "(kicad_pcb (version " + std::to_string( SEXPR_BOARD_FILE_VERSION )
                       + ") (generator \"pcbnew\") " + paper;

    if( hasTitleBlock )
        text += aDocProps[ "titleBlock" ].get<std::string>();

    text += ")";

    try
    {
        PCB_IO_KICAD_SEXPR     io;
        std::unique_ptr<BOARD_ITEM> parsed( io.Parse( wxString::FromUTF8( text ) ) );

        if( !parsed || parsed->Type() != PCB_T )
            return false;

        BOARD* board = static_cast<BOARD*>( parsed.get() );

        if( !paper.empty() )
            aPage = board->GetPageSettings();

        if( hasTitleBlock )
            aTitleBlock = board->GetTitleBlock();
    }
    catch( const IO_ERROR& ioe )
    {
        wxLogTrace( traceCollab, wxS( "docProps: parse failed: %s" ), ioe.What() );
        return false;
    }

    return true;
}


bool PCB_COLLAB::ApplyItemChange( BOARD* aBoard, const nlohmann::json& aChange,
                                  BOARD_COMMIT* aCommit, KIGFX::PCB_VIEW* aView )
{
    if( !aBoard || !aChange.is_object() )
        return false;

    try
    {
        KIID        id( wxString::FromUTF8( aChange.value( "id", "" ) ) );
        std::string kind = aChange.value( "kind", "" );
        std::string sexpr = aChange.value( "sexpr", "" );

        BOARD_ITEM* item = aBoard->ResolveItem( id, true );

        // Ops address top-level board items only; a hit on a child (pad, field,
        // table cell) means a malformed or unsupported op.
        if( item && item->GetParent() && item->GetParent() != aBoard )
        {
            wxLogTrace( traceCollab, wxS( "ApplyItemChange: %s addresses a child item; skipped" ),
                        id.AsString() );
            return false;
        }

        if( kind == "REMOVED" )
        {
            if( !item )
            {
                // Not on the board, but about to be: an add staged earlier in this same
                // commit (someone's concurrent re-add, overtaken by this deletion).  Drop
                // the add rather than let the push revive what was just deleted.
                if( aCommit )
                {
                    if( const COMMIT::COMMIT_LINE* add = stagedAddOf( *aCommit, id ) )
                    {
                        EDA_ITEM* orphan = add->m_item;

                        // Staging the removal of a staged add cancels the add
                        // (COMMIT::Stage); the never-added item is ours to free.
                        aCommit->Remove( orphan );
                        delete orphan;
                    }
                }

                return true;    // already gone: delete beats concurrent modify (LWW)
            }

            // A removed group must release its members first: their back-
            // pointers would dangle at the deleted group otherwise (IsLocked
            // walks them, and crashed on exactly that).
            if( PCB_GROUP* group = dynamic_cast<PCB_GROUP*>( item ) )
                group->RemoveAll();

            if( aCommit )
            {
                // The push detaches it; ApplyRemoteOp frees what the commit ends up
                // removing -- which may not be this item, if a newer own change of it
                // is re-asserted later in the same commit.
                aCommit->Remove( item );
            }
            else
            {
                aBoard->Remove( item );
                delete item;
            }

            return true;
        }

        if( kind == "ADDED" || ( kind == "MODIFIED" && !sexpr.empty() ) )
        {
            BOARD_ITEM* fresh = parseItemSexpr( sexpr, id );

            if( !fresh )
                return false;

            if( !typeSupportsSexprTransfer( fresh ) )
            {
                wxLogTrace( traceCollab, wxS( "ApplyItemChange: %s transfer not supported yet" ),
                            fresh->GetClass() );
                delete fresh;
                return false;
            }

            // The fill came with the zone.  Whether it is current only its author knows:
            // a zone sent by the fill itself ("zoneFill") is, anything else may have been
            // edited since it was last filled.
            if( ZONE* zone = dynamic_cast<ZONE*>( fresh ) )
                zone->SetNeedRefill( !aChange.value( "zoneFill", false ) );

            BOARD_ITEM* live = nullptr;

            if( item )
            {
                // Upsert-replace: highest seq wins wholesale.
                if( aCommit )
                    aCommit->Modify( item );

                // Old members' back-pointers must be cleared before the swap
                // hands the live item the parsed (empty) member list.
                if( PCB_GROUP* liveGroup = dynamic_cast<PCB_GROUP*>( item ) )
                    liveGroup->RemoveAll();

                // A footprint or table swap moves the child objects (pads, fields,
                // cells) into `fresh`, which is deleted below; evict the old
                // children from the view and connectivity while the item still
                // owns them, mirroring BOARD_COMMIT::Revert.  The commit push
                // re-adds the new children via connectivity->Update / view->Add.
                bool hasChildren = item->Type() == PCB_FOOTPRINT_T
                                   || item->Type() == PCB_TABLE_T;

                if( aView && hasChildren )
                    aView->Remove( item );

                if( std::shared_ptr<CONNECTIVITY_DATA> conn = aBoard->GetConnectivity() )
                    conn->Remove( item );

                // Component classes are owned by this board's manager; keep the
                // receiver's own object across the swap (the parsed copy's was
                // scrubbed with the parse board it came from).
                const COMPONENT_CLASS* prevClass = nullptr;

                if( FOOTPRINT* footprint = dynamic_cast<FOOTPRINT*>( item ) )
                    prevClass = footprint->GetStaticComponentClass();

                // A fragment cannot carry usable pad nets, so what the live footprint had is
                // the only truth for any pad the author did not name.
                const std::map<wxString, wxString> prevPadNets = capturePadNets( item );

                item->SwapItemData( fresh );

                // The swap moved the parsed (orphaned) net pointers onto the live
                // item; re-resolve against this board by name.
                resolveNetByName( aBoard, item, aChange );

                if( FOOTPRINT* footprint = dynamic_cast<FOOTPRINT*>( item ) )
                {
                    applyPadNets( aBoard, footprint, aChange );
                    restorePadNets( aBoard, footprint, aChange, prevPadNets );
                    footprint->SetStaticComponentClass( prevClass );
                }

                if( aView && hasChildren )
                    aView->Add( item );

                delete fresh;
                live = item;
            }
            else if( kind == "ADDED" )
            {
                resolveNetByName( aBoard, fresh, aChange );

                if( FOOTPRINT* footprint = dynamic_cast<FOOTPRINT*>( fresh ) )
                    applyPadNets( aBoard, footprint, aChange );

                if( aCommit )
                    aCommit->Add( fresh );
                else
                    aBoard->Add( fresh );

                live = fresh;
            }
            else
            {
                // Replace of an item deleted in the meantime: delete beats modify.
                delete fresh;
            }

            // Group membership travels by uuid and resolves against this
            // board; members not (yet) present are skipped, and a later
            // replace re-asserts them (LWW).
            if( live && aChange.contains( "groupMembers" ) )
            {
                if( PCB_GROUP* group = dynamic_cast<PCB_GROUP*>( live ) )
                {
                    group->RemoveAll();

                    for( const nlohmann::json& memberId :
                         aChange.value( "groupMembers", nlohmann::json::array() ) )
                    {
                        if( !memberId.is_string() )
                            continue;

                        const KIID  memberKiid( wxString::FromUTF8( memberId.get<std::string>() ) );
                        BOARD_ITEM* member = aBoard->ResolveItem( memberKiid, true );

                        // A member this same commit adds is staged, not on the board
                        // yet: a pasted group, or a tuning pattern arriving with the
                        // tracks it generated.  Without this the group landed empty.
                        bool staged = false;

                        if( !member && aCommit )
                        {
                            if( const COMMIT::COMMIT_LINE* add = stagedAddOf( *aCommit, memberKiid ) )
                            {
                                member = dynamic_cast<BOARD_ITEM*>( add->m_item );
                                staged = member != nullptr;
                            }
                        }

                        // A member the same commit removes is about to be freed.  Senders
                        // no longer list one, but an older client or the browser might.
                        if( member && aCommit && stagedRemovalOf( *aCommit, member ) )
                            member = nullptr;

                        // (A staged item's parent is whatever the parser left; the push
                        // sets it.  Only an item already on the board can be a child.)
                        if( member && member != group
                            && ( staged || !member->GetParent() || member->GetParent() == aBoard ) )
                        {
                            group->AddItem( member );
                        }
                    }
                }
            }

            return true;
        }

        if( kind == "MODIFIED" )
        {
            if( !item )
                return true;    // deleted concurrently: no-op (LWW)

            // Staged for removal in this very commit: the deletion wins here too, as it
            // does on every other client, where the same property edit finds no item.
            if( aCommit && stagedEntry( *aCommit, item, CHT_REMOVE ) )
                return true;

            std::vector<PROPERTY_RESOLUTION> resolutions;

            for( const nlohmann::json& propJson : aChange.value( "properties",
                                                                 nlohmann::json::array() ) )
            {
                PROPERTY_DELTA delta = PROPERTY_DELTA::FromJson( propJson );

                PROPERTY_RESOLUTION resolution;
                resolution.name = delta.name;
                resolution.kind = PROP_RES::CUSTOM;
                resolution.customValue = delta.after;
                resolutions.push_back( std::move( resolution ) );
            }

            if( resolutions.empty() )
                return true;

            if( aCommit )
                aCommit->Modify( item );

            // The CUSTOM path sources values from the resolution payload only, so
            // no ours/theirs/ancestor items are needed.
            ApplyPropertyResolutions( item, resolutions, nullptr, nullptr, nullptr );

            return true;
        }

        wxLogTrace( traceCollab, wxS( "ApplyItemChange: unknown change kind '%s'" ),
                    wxString::FromUTF8( kind ) );
        return false;
    }
    catch( const nlohmann::json::exception& e )
    {
        wxLogTrace( traceCollab, wxS( "ApplyItemChange: malformed change: %s" ),
                    wxString::FromUTF8( e.what() ) );
        return false;
    }
}


void PCB_COLLAB::ApplyRemoteOp( BOARD* aBoard, const nlohmann::json& aChanges,
                                const std::vector<const nlohmann::json*>& aNewerOwnChanges,
                                TOOL_MANAGER* aToolMgr, KIGFX::PCB_VIEW* aView,
                                const std::function<void( BOARD_ITEM* )>& aBeforeFree,
                                const wxString& aLocalMessage, BOARD_COMMIT* aCommit,
                                int aPushFlags, std::vector<std::string>* aFailedIds )
{
    // A selected pad or field of a footprint this replaces or removes would be left in the
    // selection, freed (see COLLAB_SELECTION).
    COLLAB_SELECTION::DropChildrenOfReplaced<PCB_SELECTION_TOOL>( aToolMgr, aChanges,
                                                                  aNewerOwnChanges );

    BOARD_COMMIT  ownCommit( aToolMgr );
    BOARD_COMMIT& commit = aCommit ? *aCommit : ownCommit;

    // Stage one change list.  Some flows (the IPC API among them) express a move as
    // REMOVED + ADDED of the same id in one batch; applying both would stage the same
    // live object as both a removal and a modification -- the removal wins and the item
    // is destroyed.  Collapse the pair: the ADDED alone upserts.  Two passes: a group
    // change resolves member uuids against the board, so members added in the same
    // list must land first.
    auto stage = [&]( const nlohmann::json& aList, const std::set<std::string>* aOnlyIds )
    {
        if( !aList.is_array() )
            return;

        std::set<std::string> reAdded;

        for( const nlohmann::json& change : aList )
        {
            if( change.is_object() && change.value( "kind", "" ) == "ADDED" )
                reAdded.insert( change.value( "id", "" ) );
        }

        // Groups after everything else, and a group that is a member of another before
        // the one holding it.
        std::vector<const nlohmann::json*> ordered;
        std::vector<const nlohmann::json*> groups;

        for( const nlohmann::json& change : aList )
        {
            if( !change.is_object() )
                continue;

            if( change.contains( "groupMembers" ) )
                groups.push_back( &change );
            else
                ordered.push_back( &change );
        }

        while( !groups.empty() )
        {
            size_t pick = 0;

            for( size_t ii = 0; ii < groups.size(); ++ii )
            {
                bool holdsPending = false;

                for( const nlohmann::json& member : ( *groups[ii] )[ "groupMembers" ] )
                {
                    for( size_t jj = 0; jj < groups.size(); ++jj )
                    {
                        if( jj != ii && member.is_string()
                            && groups[jj]->value( "id", "" ) == member.get<std::string>() )
                        {
                            holdsPending = true;
                        }
                    }
                }

                if( !holdsPending )
                {
                    pick = ii;
                    break;
                }
            }

            ordered.push_back( groups[pick] );
            groups.erase( groups.begin() + pick );
        }

        {
            for( const nlohmann::json* changePtr : ordered )
            {
                const nlohmann::json& change = *changePtr;

                std::string id = change.value( "id", "" );

                if( change.value( "kind", "" ) == "REMOVED" && reAdded.count( id ) )
                    continue;

                if( aOnlyIds && !aOnlyIds->count( id ) )
                    continue;

                bool applied = false;

                try
                {
                    applied = ApplyItemChange( aBoard, change, &commit, aView );
                }
                catch( ... )
                {
                    // Only a host that asked for the failures goes on after a throwing change
                    if( !aFailedIds )
                        throw;
                }

                if( !applied )
                {
                    if( aFailedIds )
                        aFailedIds->push_back( id );

                    if( wxGetEnv( wxS( "KICAD_LOG_TO_STDERR" ), nullptr ) )
                    {
                        fprintf( stderr, "COLLAB apply failed: kind=%s type=%s id=%s\n",
                                 change.value( "kind", "?" ).c_str(),
                                 change.value( "typeName", "?" ).c_str(), id.c_str() );
                    }
                }
            }
        }
    };

    stage( aChanges, nullptr );

    // Last-writer-wins repair: every own change list here is provably NEWER than this op.
    // Re-assert it over the items the op touched, or a concurrent older edit would
    // clobber ours on our side only and the boards would diverge.  Oldest first, so
    // where two own edits touch one item the later one is what stands.
    std::set<std::string> remoteIds;

    if( aChanges.is_array() )
    {
        for( const nlohmann::json& change : aChanges )
        {
            if( change.is_object() )
                remoteIds.insert( change.value( "id", "" ) );
        }
    }

    for( const nlohmann::json* own : aNewerOwnChanges )
    {
        if( own )
            stage( *own, &remoteIds );
    }

    // What the push will detach is what the commit ends up staging as a removal -- not
    // what was asked for along the way: a re-asserted own upsert turns a staged removal
    // back into a modification and the item stays on the board, and the same item can be
    // asked for twice.  Freeing by request left freed items in the board's containers.
    std::vector<BOARD_ITEM*> detached;

    for( const COMMIT::COMMIT_LINE& entry : commit.GetEntries() )
    {
        if( ( entry.m_type & CHT_TYPE ) != CHT_REMOVE )
            continue;

        BOARD_ITEM* item = dynamic_cast<BOARD_ITEM*>( entry.m_item );

        if( item && std::find( detached.begin(), detached.end(), item ) == detached.end() )
            detached.push_back( item );
    }

    if( !aLocalMessage.IsEmpty() )
    {
        // A local edit: the undo list takes what the push removes, so nothing is freed.
        if( !commit.Empty() )
            commit.Push( aLocalMessage );

        return;
    }

    if( !commit.Empty() )
        commit.Push( _( "Remote Edit" ), SKIP_UNDO | aPushFlags );

    for( BOARD_ITEM* item : detached )
    {
        // The push detached removed items from the board, view and selection but did
        // not free them (SKIP_UNDO).  One it left on the board after all is not ours to
        // free: a freed item still in the board's containers is a crash in waiting.
        if( aBoard->ResolveItem( item->m_Uuid, true ) == item )
        {
            wxLogTrace( traceCollab, wxS( "ApplyRemoteOp: %s still on the board; not freed" ),
                        item->m_Uuid.AsString() );
            continue;
        }

        // Nothing may still list it as a member once it is gone.
        if( EDA_GROUP* holder = item->GetParentGroup() )
            holder->RemoveItem( item );

        if( aBeforeFree )
            aBeforeFree( item );

        delete item;
    }
}
