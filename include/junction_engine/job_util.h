/*
 * Junction engine: what the job runners of the board and the schematic module share (reading a
 * job request, the log of what a job reported, the listing of the files it wrote).
 *
 * This program is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
 * PARTICULAR PURPOSE.  See the GNU General Public License for more details.
 */

#ifndef JUNCTION_ENGINE_JOB_UTIL_H
#define JUNCTION_ENGINE_JOB_UTIL_H

#include <algorithm>
#include <map>
#include <string>
#include <vector>

#include <wx/dir.h>
#include <wx/filename.h>
#include <wx/string.h>

#include <nlohmann/json.hpp>

#include <compatibility_report.h>
#include <jobs/job_export_bom.h>
#include <reporter.h>

namespace JX
{
using json = nlohmann::json;

inline wxString str( const json& aJson, const char* aKey, const wxString& aDefault = wxEmptyString )
{
    if( aJson.contains( aKey ) && aJson[aKey].is_string() )
        return wxString::FromUTF8( aJson[aKey].get<std::string>() );

    return aDefault;
}


inline bool flag( const json& aJson, const char* aKey, bool aDefault )
{
    if( aJson.contains( aKey ) && aJson[aKey].is_boolean() )
        return aJson[aKey].get<bool>();

    return aDefault;
}


inline std::map<wxString, wxString> stringMap( const json& aJson, const char* aKey )
{
    std::map<wxString, wxString> out;

    if( aJson.contains( aKey ) && aJson[aKey].is_object() )
    {
        for( auto it = aJson[aKey].begin(); it != aJson[aKey].end(); ++it )
        {
            if( it.value().is_string() )
                out[wxString::FromUTF8( it.key() )] = wxString::FromUTF8( it.value().get<std::string>() );
        }
    }

    return out;
}


/// Everything the handler reports, kept in order for the host.
class JOB_LOG : public REPORTER
{
public:
    REPORTER& Report( const wxString& aText, SEVERITY aSeverity = RPT_SEVERITY_UNDEFINED ) override
    {
        const char* sev = aSeverity == RPT_SEVERITY_ERROR     ? "error"
                          : aSeverity == RPT_SEVERITY_WARNING ? "warning"
                          : aSeverity == RPT_SEVERITY_ACTION  ? "action"
                          : aSeverity == RPT_SEVERITY_DEBUG   ? "debug"
                                                              : "info";
        wxString text = aText;

        text.Trim( true );

        if( !text.IsEmpty() )
            m_lines.push_back( { { "severity", sev }, { "text", std::string( text.ToUTF8() ) } } );

        if( aSeverity == RPT_SEVERITY_ERROR )
            m_errors = true;

        return *this;
    }

    bool HasMessage() const override { return !m_lines.empty(); }
    bool HasMessageOfSeverity( int aSeverityMask ) const override
    {
        return ( aSeverityMask & RPT_SEVERITY_ERROR ) && m_errors;
    }

    json m_lines = json::array();
    bool m_errors = false;
};


inline void listFiles( const wxString& aDir, const wxString& aRel, json& aOut )
{
    wxDir dir( aDir );

    if( !dir.IsOpened() )
        return;

    std::vector<wxString> names;
    wxString              name;

    for( bool more = dir.GetFirst( &name ); more; more = dir.GetNext( &name ) )
        names.push_back( name );

    // a directory comes back in the file system's own order, which is not the same everywhere
    std::sort( names.begin(), names.end() );

    for( const wxString& n : names )
    {
        wxString full = aDir + wxFileName::GetPathSeparator() + n;
        wxString rel = aRel.IsEmpty() ? n : aRel + wxS( "/" ) + n;

        if( wxFileName::DirExists( full ) )
        {
            listFiles( full, rel, aOut );
        }
        else
        {
            wxFileName fn( full );
            aOut.push_back( { { "name", std::string( rel.ToUTF8() ) },
                              { "bytes", (double) fn.GetSize().ToDouble() } } );
        }
    }
}

/// A compatibility report (File > Export > For Older KiCad Version) as the dialogs read it.
inline nlohmann::json compatReport( const COMPATIBILITY_REPORT& aReport, const wxString& aTarget )
{
    nlohmann::json entries = nlohmann::json::array();

    for( const COMPAT_ENTRY& e : aReport.Entries() )
    {
        const char* bucket = e.m_bucket == DOWNGRADE_BUCKET::KEEP    ? "keep"
                             : e.m_bucket == DOWNGRADE_BUCKET::LOWER ? "lower"
                             : e.m_bucket == DOWNGRADE_BUCKET::DROP  ? "drop"
                                                                     : "block";

        entries.push_back( { { "bucket", bucket },
                             { "feature", std::string( e.m_feature.ToUTF8() ) },
                             { "detail", std::string( e.m_detail.ToUTF8() ) },
                             { "count", e.m_count } } );
    }

    return { { "target", std::string( aTarget.ToUTF8() ) },
             { "entries", entries },
             { "lossy", aReport.IsLossy() },
             { "blocked", aReport.IsBlocked() },
             { "text", std::string( aReport.ToText( aTarget ).ToUTF8() ) } };
}
/// kicad-cli's starting values for the BOM job, for every setting the request leaves out, so a job with no settings
/// writes what `kicad-cli sch export bom` writes.
inline void bomCliDefaults( JOB_EXPORT_BOM* aJob, const nlohmann::json& aSet )
{
    auto has = [&]( const char* aKey ) { return aSet.is_object() && aSet.contains( aKey ); };

    if( !has( "field_delimiter" ) )
        aJob->m_fieldDelimiter = wxS( "," );

    if( !has( "string_delimiter" ) )
        aJob->m_stringDelimiter = wxS( "\"" );

    if( !has( "ref_delimiter" ) )
        aJob->m_refDelimiter = wxS( "," );

    if( !has( "ref_range_delimiter" ) )
        aJob->m_refRangeDelimiter = wxS( "-" );

    if( !has( "fields_ordered" ) && !has( "bom_preset_name" ) )
    {
        aJob->m_fieldsOrdered = { wxS( "Reference" ), wxS( "Value" ), wxS( "Footprint" ), wxS( "QUANTITY" ),
                                  wxS( "DNP" ) };

        if( !has( "fields_labels" ) )
            aJob->m_fieldsLabels = { wxS( "Refs" ), wxS( "Value" ), wxS( "Footprint" ), wxS( "Qty" ), wxS( "DNP" ) };
    }

    if( !has( "sort_field" ) )
        aJob->m_sortField = wxS( "Reference" );

    if( !has( "sort_asc" ) )
        aJob->m_sortAsc = true;
}
} // namespace JX

#endif
