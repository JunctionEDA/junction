/*
 * This program source code file is part of Junction, a KiCad fork.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of the GNU General
 * Public License as published by the Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 */

#include "fab_stackups.h"
#include "fab_stackups_data.h"

#include <algorithm>
#include <set>
#include <json_common.h>

namespace FAB_STACKUPS
{

static std::string str( const nlohmann::json& aJ, const char* aKey )
{
    auto it = aJ.find( aKey );
    return it != aJ.end() && it->is_string() ? it->get<std::string>() : std::string();
}


static double num( const nlohmann::json& aJ, const char* aKey, double aDefault )
{
    auto it = aJ.find( aKey );
    return it != aJ.end() && it->is_number() ? it->get<double>() : aDefault;
}


static std::vector<std::string> strings( const nlohmann::json& aJ, const char* aKey )
{
    std::vector<std::string> out;
    auto it = aJ.find( aKey );

    if( it != aJ.end() && it->is_array() )
        for( const nlohmann::json& s : *it )
            out.push_back( s.get<std::string>() );

    return out;
}


static DATA parse()
{
    DATA d;
    nlohmann::json j = nlohmann::json::parse( reinterpret_cast<const char*>( FAB_STACKUPS_JSON ),
                                              reinterpret_cast<const char*>( FAB_STACKUPS_JSON ) + FAB_STACKUPS_JSON_SIZE );

    d.checked = str( j, "checked" );

    for( const nlohmann::json& t : j["types"] )
        d.types.emplace_back( t[0].get<std::string>(), t[1].get<std::string>() );

    for( const nlohmann::json& k : j["keys"] )
        d.keys.emplace_back( k[0].get<std::string>(), k[1].get<std::string>() );

    d.always = strings( j, "always" );
    d.rigidFlexDefaults = j["rigidFlexDefaults"].dump();

    for( const nlohmann::json& c : j["colors"] )
        d.customColors[c[0].get<std::string>()] = c[1].get<std::string>();

    for( const nlohmann::json& v : j["vendors"] )
    {
        VENDOR vendor;
        vendor.name = str( v, "name" );
        vendor.mask = strings( v, "mask" );
        vendor.silk = strings( v, "silk" );
        vendor.coverlay = strings( v, "coverlay" );

        for( auto& [k, url] : v["pages"].items() )
            vendor.pages[k] = url.get<std::string>();

        for( auto& [k, text] : v["notes"].items() )
            vendor.notes[k] = text.get<std::string>();

        d.vendors.push_back( std::move( vendor ) );
    }

    for( const nlohmann::json& b : j["builds"] )
    {
        BUILD build;
        build.id = str( b, "id" );
        build.vendor = str( b, "vendor" );
        build.type = str( b, "type" );
        build.derived = str( b, "derived" );
        build.source = str( b, "source" );
        build.checked = str( b, "checked" );
        build.nominal = num( b, "nominal", 0 );
        build.stack = num( b, "stack", 0 );
        build.w50 = num( b, "w50", 0 );
        build.copper = (int) num( b, "copper", 2 );
        build.flexPart = b.value( "flex", false );

        if( b.contains( "flexJson" ) )
            build.flexJson = b["flexJson"].dump();

        for( auto& [k, o] : b["opts"].items() )
            build.opts[k] = { o[0].get<std::string>(), o[1].get<double>() };

        const nlohmann::json& kinds = b["maskKinds"];

        for( const nlohmann::json& r : b["rows"] )
        {
            ROW row;
            row.name = str( r, "name" );
            row.type = str( r, "type" );
            row.material = str( r, "material" );
            row.hasThickness = r.contains( "thickness" );
            row.thickness = num( r, "thickness", 0 );
            row.epsilonR = num( r, "er", 1 );
            row.lossTangent = num( r, "lt", 0 );
            row.color = str( r, "color" );

            if( kinds.contains( row.name ) )
                row.colorKind = kinds[row.name].get<std::string>();

            if( r.contains( "subs" ) )
            {
                for( const nlohmann::json& s : r["subs"] )
                    row.subs.push_back( { num( s, "thickness", 0 ), str( s, "material" ), num( s, "er", 4.5 ),
                                          num( s, "lt", 0.02 ), str( s, "color" ) } );
            }

            build.rows.push_back( std::move( row ) );
        }

        d.builds.push_back( std::move( build ) );
    }

    return d;
}


const DATA& Get()
{
    static const DATA data = parse();
    return data;
}


const BUILD* Resolve( const std::string& aVendor, const std::string& aType,
                      const std::map<std::string, std::string>& aPicks,
                      const std::map<std::string, std::string>& aPrefer,
                      std::vector<OPTION_DIM>& aDims, int* aCount )
{
    const DATA& d = Get();
    std::vector<const BUILD*> all;

    for( const BUILD& b : d.builds )
    {
        if( b.vendor == aVendor && b.type == aType )
            all.push_back( &b );
    }

    if( aCount )
        *aCount = (int) all.size();

    aDims.clear();

    auto varies =
            [&]( const std::string& aKey )
            {
                std::set<std::string> seen;

                for( const BUILD* b : all )
                    seen.insert( b->opts.at( aKey ).first );

                return seen.size() > 1;
            };

    std::vector<const BUILD*> pool = all;

    // The same walk as resolveFabOptions() in fab-stackups.ts
    for( const auto& [key, label] : d.keys )
    {
        if( pool.empty() )
            break;

        std::vector<std::pair<std::string, double>> seen;

        for( const BUILD* b : pool )
        {
            const auto& o = b->opts.at( key );

            if( std::none_of( seen.begin(), seen.end(), [&]( const auto& s ) { return s.first == o.first; } ) )
                seen.push_back( o );
        }

        // by the option's size, the stackups by name (byte order, as fab-stackups.ts)
        std::stable_sort( seen.begin(), seen.end(),
                          []( const auto& a, const auto& b )
                          {
                              return a.second != b.second ? a.second < b.second : a.first < b.first;
                          } );

        auto offered =
                [&]( const std::map<std::string, std::string>& aMap, std::string& aOut )
                {
                    auto it = aMap.find( key );

                    if( it == aMap.end() )
                        return false;

                    for( const auto& s : seen )
                    {
                        if( s.first == it->second )
                        {
                            aOut = s.first;
                            return true;
                        }
                    }

                    return false;
                };

        std::string want;

        if( !offered( aPicks, want ) && !offered( aPrefer, want ) )
            want = seen.front().first;

        std::vector<const BUILD*> next;

        for( const BUILD* b : pool )
        {
            if( b->opts.at( key ).first == want )
                next.push_back( b );
        }

        pool = std::move( next );

        if( seen.size() == 1 && seen.front().first.empty() )
            continue;

        bool always = std::find( d.always.begin(), d.always.end(), key ) != d.always.end();

        if( key == "build" ? seen.size() > 1 : always || varies( key ) )
        {
            OPTION_DIM dim;
            dim.key = key;
            dim.label = label;
            dim.value = want;

            for( const auto& s : seen )
                dim.values.push_back( s.first );

            aDims.push_back( std::move( dim ) );
        }
    }

    return pool.empty() ? nullptr : pool.front();
}


std::string WithFlexPart( const std::string& aRigidFlexJson, const BUILD& aBuild )
{
    nlohmann::json rf = nlohmann::json::parse( aRigidFlexJson, nullptr, false );

    // rigidFlexSettings(): a missing or unreadable object is the defaults
    if( !rf.is_object() )
        rf = nlohmann::json::parse( Get().rigidFlexDefaults );

    if( aBuild.flexJson.empty() )
        return rf.dump();

    nlohmann::json part = nlohmann::json::parse( aBuild.flexJson );
    nlohmann::json stackups = nlohmann::json::array();

    if( rf.contains( "stackups" ) && rf["stackups"].is_array() )
    {
        for( const nlohmann::json& t : rf["stackups"] )
        {
            if( !( t.is_object() && t.contains( "name" ) && t["name"] == part["name"] ) )
                stackups.push_back( t );
        }
    }

    stackups.push_back( part );
    rf["stackups"] = stackups;
    return rf.dump();
}


std::string ColorLabel( const std::string& aColor )
{
    for( const auto& [label, value] : Get().customColors )
    {
        if( value == aColor )
            return label;
    }

    return aColor;
}

} // namespace FAB_STACKUPS
