/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright (C) 2023 Mark Roszko <mark.roszko@gmail.com>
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

#include <wx/filename.h>
#include <wx/hyperlink.h>
#include <wx/panel.h>
#include <wx/scrolwin.h>
#include <wx/sizer.h>
#include <wx/settings.h>
#include <wx/statline.h>
#include <wx/stattext.h>
#include <wx/string.h>
#include <wx/intl.h>

#include <paths.h>

#include <notifications_manager.h>
#include <widgets/kistatusbar.h>
#include <widgets/kistatusbar_popup.h>

#include <json_common.h>

#include <core/wx_stl_compat.h>
#include <core/json_serializers.h>
#include <core/kicad_algo.h>

#include <algorithm>
#include <fstream>
#include <list>
#include <unordered_map>
#include <vector>


NLOHMANN_DEFINE_TYPE_NON_INTRUSIVE( NOTIFICATION, title, description, href, key, date )

class NOTIFICATION_PANEL : public wxPanel
{
public:
    NOTIFICATION_PANEL( wxWindow* aParent, NOTIFICATIONS_MANAGER* aManager,
                        const NOTIFICATION& aNotification, int aWidth ) :
            wxPanel( aParent, wxID_ANY, wxDefaultPosition, wxDefaultSize, wxBORDER_NONE )
    {
        const int   pad = FromDIP( 14 );
        const int   width = aWidth - 2 * pad;
        wxBoxSizer* content = new wxBoxSizer( wxVERTICAL );

        auto addText = [&]( const wxString& aText, bool aTitle )
        {
            if( aText.IsEmpty() )
                return;

            auto* label = new wxStaticText( this, wxID_ANY, wxEmptyString );

            if( aTitle )
                label->SetFont( GetFont().Bold() );

            label->SetLabelText( aText );
            label->Wrap( width );
            content->Add( label, 0, wxEXPAND | wxBOTTOM, FromDIP( aTitle ? 4 : 8 ) );
        };

        addText( aNotification.title, true );
        addText( aNotification.description, false );

        auto* actions = new wxBoxSizer( wxHORIZONTAL );

        if( !aNotification.href.IsEmpty() )
        {
            auto* details = new wxHyperlinkCtrl( this, wxID_ANY, _( "View Details" ),
                                                 aNotification.href );
            details->Bind( wxEVT_HYPERLINK, &NOTIFICATION_PANEL::onDetails, this );
            actions->Add( details, 0, wxALIGN_CENTER_VERTICAL );
        }

        actions->AddStretchSpacer();

        auto* dismiss = new wxHyperlinkCtrl( this, wxID_ANY, _( "Dismiss" ), wxEmptyString );
        dismiss->Bind( wxEVT_HYPERLINK,
                       [this, aManager, key = aNotification.key]( wxHyperlinkEvent& )
                       {
                           // Removing the notification also destroys this control.
                           CallAfter( [aManager, key]() { aManager->Remove( key ); } );
                       } );
        actions->Add( dismiss, 0, wxALIGN_CENTER_VERTICAL );
        content->Add( actions, 0, wxEXPAND );

        auto* row = new wxBoxSizer( wxVERTICAL );
        row->Add( new wxStaticLine( this ), 0, wxEXPAND | wxLEFT | wxRIGHT, pad );
        row->Add( content, 0, wxEXPAND | wxALL, pad );
        SetSizer( row );
    }

private:
    void onDetails( wxHyperlinkEvent& aEvent )
    {
        wxString url = aEvent.GetURL();

        if( url.StartsWith( wxS( "kicad://" ) ) )
        {
            url.Replace( wxS( "kicad://" ), wxS( "" ) );

            if( url == wxS( "pcm" ) )
            {
                // TODO
            }
        }
        else
        {
            wxLaunchDefaultBrowser( aEvent.GetURL(), wxBROWSER_NEW_WINDOW );
        }
    }
};


class NOTIFICATIONS_LIST : public KISTATUSBAR_POPUP
{
public:
    NOTIFICATIONS_LIST( NOTIFICATIONS_MANAGER* aManager, wxWindow* aParent, wxPoint aCorner ) :
            KISTATUSBAR_POPUP( aParent ),
            m_manager( aManager ),
            m_corner( aCorner )
    {
        const int pad = FromDIP( 14 );

        SetBackgroundColour( wxSystemSettings::GetColour( wxSYS_COLOUR_3DFACE ) );
        auto* layout = new wxBoxSizer( wxVERTICAL );
        m_heading = new wxStaticText( this, wxID_ANY, wxEmptyString );
        m_heading->SetFont( GetFont().Bold() );
        layout->Add( m_heading, 0, wxEXPAND | wxLEFT | wxRIGHT | wxTOP, pad );

        layout->AddSpacer( FromDIP( 5 ) );
        m_empty = new wxStaticText( this, wxID_ANY,
                                    _( "Library, package and workspace updates appear here." ) );
        m_empty->SetFont( GetFont().Smaller() );
        m_empty->Wrap( FromDIP( 248 ) );
        layout->Add( m_empty, 0, wxEXPAND | wxLEFT | wxRIGHT, pad );

        m_scroll = new wxScrolledWindow( this, wxID_ANY, wxDefaultPosition, wxDefaultSize,
                                         wxVSCROLL | wxBORDER_NONE );
        m_scroll->SetScrollRate( 0, FromDIP( 8 ) );
        m_cards = new wxBoxSizer( wxVERTICAL );
        m_scroll->SetSizer( m_cards );
        layout->Add( m_scroll, 1, wxEXPAND | wxTOP, FromDIP( 4 ) );
        layout->AddSpacer( FromDIP( 8 ) );

        SetSizer( layout );
    }

    void Add( NOTIFICATION* aNoti )
    {
        // A progress update replaces its previous card in a single layout pass.
        if( auto it = m_panels.find( aNoti ); it != m_panels.end() )
        {
            m_cards->Detach( it->second );
            it->second->Destroy();
        }

        const int scrollbar = std::max( 0, wxSystemSettings::GetMetric( wxSYS_VSCROLL_X, this ) );
        auto* panel = new NOTIFICATION_PANEL( m_scroll, m_manager, *aNoti,
                                              FromDIP( 348 ) - scrollbar );

        m_panels[aNoti] = panel;
        m_cards->Prepend( panel, 0, wxEXPAND );

        if( IsShown() )
            resize();
    }

    void Remove( NOTIFICATION* aNoti )
    {
        auto it = m_panels.find( aNoti );

        if( it == m_panels.end() )
            return;

        m_cards->Detach( it->second );
        it->second->Destroy();
        m_panels.erase( it );
        resize();
    }

    void ShowList()
    {
        resize();
        PopupAt( m_corner );
    }

private:
    void resize()
    {
        const bool empty = m_panels.empty();

        m_heading->SetLabel( empty ? _( "No notifications" )
                                   : wxString::Format( _( "Notifications (%zu)" ), m_panels.size() ) );
        m_empty->Show( empty );
        m_scroll->Show( !empty );

        const int height = m_cards->GetMinSize().y;
        m_scroll->SetMinSize( wxSize( -1, std::min( height, FromDIP( 340 ) ) ) );

        // The bell is the anchor even as a long message arrives or the last one is dismissed.
        SetClientSize( FromDIP( empty ? 276 : 348 ), GetSizer()->GetMinSize().y );
        Layout();
        m_scroll->SetVirtualSize( m_scroll->GetClientSize().x, height );
        m_scroll->Layout();

        if( IsShown() )
            Move( m_corner - GetSize() );
    }

    NOTIFICATIONS_MANAGER*                                 m_manager;
    wxPoint                                                m_corner;
    wxStaticText*                                          m_heading;
    wxStaticText*                                          m_empty;
    wxScrolledWindow*                                      m_scroll;
    wxBoxSizer*                                            m_cards;
    std::unordered_map<NOTIFICATION*, NOTIFICATION_PANEL*> m_panels;
};


NOTIFICATIONS_MANAGER::NOTIFICATIONS_MANAGER()
{
    m_destFileName = wxFileName( PATHS::GetUserCachePath(), wxT( "notifications.json" ) );
}


void NOTIFICATIONS_MANAGER::Load()
{
    nlohmann::json saved_json;

    std::ifstream saved_json_stream( m_destFileName.GetFullPath().fn_str() );

    try
    {
        saved_json_stream >> saved_json;

        m_notifications = saved_json.get<std::list<NOTIFICATION>>();
    }
    catch( std::exception& )
    {
        // failed to load the json, which is fine, default to no notifications
    }

    if( wxGetEnv( wxT( "KICAD_TEST_NOTI" ), nullptr ) )
    {
        CreateOrUpdate( wxS( "test" ), wxS( "Test Notification" ), wxS( "Test please ignore" ),
                        wxS( "https://kicad.org" ) );
    }
}


void NOTIFICATIONS_MANAGER::Save()
{
    std::ofstream jsonFileStream( m_destFileName.GetFullPath().fn_str() );

    nlohmann::json saveJson = nlohmann::json( m_notifications );
    jsonFileStream << std::setw( 4 ) << saveJson << std::endl;
    jsonFileStream.flush();
    jsonFileStream.close();
}


void NOTIFICATIONS_MANAGER::CreateOrUpdate( const wxString& aKey,
                                            const wxString& aTitle,
                                            const wxString& aDescription,
                                            const wxString& aHref )
{
    wxCHECK_RET( !aKey.IsEmpty(), wxS( "Notification key must not be empty" ) );

    auto it = std::find_if( m_notifications.begin(), m_notifications.end(),
                            [&]( const NOTIFICATION& noti )
                            {
                                return noti.key == aKey;
                            } );

    NOTIFICATION* noti = nullptr;

    if( it != m_notifications.end() )
    {
        if( it->title == aTitle && it->description == aDescription && it->href == aHref )
            return;

        m_notifications.splice( m_notifications.end(), m_notifications, it );
        noti = &*it;
        noti->title = aTitle;
        noti->description = aDescription;
        noti->href = aHref;
    }
    else
    {
        noti = &m_notifications.emplace_back( NOTIFICATION{ aTitle, aDescription, aHref,
                                                            aKey, wxEmptyString } );
    }

    for( NOTIFICATIONS_LIST* list : m_shownDialogs )
        list->Add( noti );

    for( KISTATUSBAR* statusBar : m_statusBars )
        statusBar->SetNotificationCount( m_notifications.size() );

    Save();
}


void NOTIFICATIONS_MANAGER::Remove( const wxString& aKey )
{
    auto it = std::find_if( m_notifications.begin(), m_notifications.end(),
                            [&]( const NOTIFICATION& noti )
                            {
                                return noti.key == aKey;
                            } );

    if( it == m_notifications.end() )
        return;

    if( m_shownDialogs.size() > 0 )
    {
        // update dialogs

        for( NOTIFICATIONS_LIST* list : m_shownDialogs )
            list->Remove( &(*it) );
    }

    m_notifications.erase( it );

    Save();

    for( KISTATUSBAR* statusBar : m_statusBars )
        statusBar->SetNotificationCount( m_notifications.size() );
}


void NOTIFICATIONS_MANAGER::RemoveWithPrefix( const wxString& aKeyPrefix )
{
    auto matches = [&]( const NOTIFICATION& noti )
    {
        return noti.key.StartsWith( aKeyPrefix );
    };

    for( NOTIFICATION& noti : m_notifications )
    {
        if( !matches( noti ) )
            continue;

        for( NOTIFICATIONS_LIST* list : m_shownDialogs )
            list->Remove( &noti );
    }

    if( std::erase_if( m_notifications, matches ) == 0 )
        return;

    Save();

    for( KISTATUSBAR* statusBar : m_statusBars )
        statusBar->SetNotificationCount( m_notifications.size() );
}


void NOTIFICATIONS_MANAGER::onListWindowDestroyed( wxWindowDestroyEvent& aEvent )
{
    // dynamic_cast fails during base destruction so compare the upcast address
    std::erase_if( m_shownDialogs, [&]( NOTIFICATIONS_LIST* dialog )
                                    {
                                        return static_cast<wxObject*>( dialog ) == aEvent.GetEventObject();
                                    } );

    aEvent.Skip();
}


void NOTIFICATIONS_MANAGER::ShowList( wxWindow* aParent, wxPoint aPos )
{
    if( KISTATUSBAR_POPUP::IsDismissingClick( typeid( NOTIFICATIONS_LIST ) ) )
        return;

    NOTIFICATIONS_LIST* list = new NOTIFICATIONS_LIST( this, aParent, aPos );

    for( NOTIFICATION& job : m_notifications )
        list->Add( &job );

    m_shownDialogs.push_back( list );

    list->Bind( wxEVT_DESTROY, &NOTIFICATIONS_MANAGER::onListWindowDestroyed, this );

    list->ShowList();
}


void NOTIFICATIONS_MANAGER::RegisterStatusBar( KISTATUSBAR* aStatusBar )
{
    m_statusBars.push_back( aStatusBar );

    // notifications should already be loaded so set the initial notification count
    aStatusBar->SetNotificationCount( m_notifications.size() );
}


void NOTIFICATIONS_MANAGER::UnregisterStatusBar( KISTATUSBAR* aStatusBar )
{
    std::erase_if( m_statusBars, [&]( KISTATUSBAR* statusBar )
                                  {
                                      return statusBar == aStatusBar;
                                  } );
}
