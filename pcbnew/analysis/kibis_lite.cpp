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

#include "kibis_lite.h"
#include "si_common.h"

#include <algorithm>
#include <sstream>

namespace ANALYSIS
{

/// IbisParser::parseDouble: a number, then an optional scale letter (M is mega); NA is no value.
static double num( const std::string* s )
{
    if( !s || *s == "NA" )
        return NAN;

    std::vector<std::string> m = RxMatch( *s, R"(^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)", false );

    if( m.empty() )
        return NAN;

    double v = std::stod( m[0] );

    if( m[0].size() < s->size() )
    {
        switch( ( *s )[m[0].size()] )
        {
        case 'T': v *= 1e12; break;
        case 'G': v *= 1e9; break;
        case 'M': v *= 1e6; break;
        case 'k': v *= 1e3; break;
        case 'm': v *= 1e-3; break;
        case 'u': v *= 1e-6; break;
        case 'n': v *= 1e-9; break;
        case 'p': v *= 1e-12; break;
        case 'f': v *= 1e-15; break;
        default: break;
        }
    }

    return v;
}


static double num( const std::vector<std::string>& t, size_t i )
{
    return i < t.size() ? num( &t[i] ) : NAN;
}


static TMM tmm( const std::vector<std::string>& t, size_t from )
{
    return { num( t, from ), num( t, from + 1 ), num( t, from + 2 ) };
}


/// IbisParser::parseDvdt: "dV/dt", NA for none.
static IBIS_DVDT dvdt( const std::vector<std::string>& t, size_t i )
{
    if( i >= t.size() || t[i] == "NA" )
        return {};

    size_t k = t[i].find( '/' );

    if( k == std::string::npos )
        return {};

    std::string a = t[i].substr( 0, k ), b = t[i].substr( k + 1 );
    return { num( &a ), num( &b ) };
}


/// compareIbisWord: keywords match whatever their case, a space and an underscore alike.
static std::string key( std::string s )
{
    s.erase( 0, s.find_first_not_of( " \t" ) );
    s.erase( s.find_last_not_of( " \t" ) + 1 );
    std::string out;
    bool        sep = false;

    for( char c : s )
    {
        if( c == ' ' || c == '_' )
        {
            sep = true;
            continue;
        }

        if( sep )
            out += '_';

        sep = false;
        out += (char) std::tolower( (unsigned char) c );
    }

    if( sep )
        out += '_';

    return out;
}


static std::vector<std::string> words( const std::string& s )
{
    std::vector<std::string> out;
    std::istringstream       in( s );
    std::string              w;

    while( in >> w )
        out.push_back( w );

    return out;
}


IBIS_FILE ParseIbis( const std::string& aText )
{
    IBIS_FILE       out;
    char            comment = '|';
    std::string     section;
    IBIS_COMPONENT* comp = nullptr;
    IBIS_MODEL*     model = nullptr;
    std::vector<std::string>* selector = nullptr;
    std::vector<std::string>  pinCols;

    std::string text;

    for( size_t i = 0; i < aText.size(); i++ )
    {
        if( aText[i] == '\r' )
        {
            text += '\n';

            if( i + 1 < aText.size() && aText[i + 1] == '\n' )
                i++;
        }
        else
        {
            text += aText[i];
        }
    }

    std::istringstream in( text );
    std::string        raw0;

    while( std::getline( in, raw0 ) )
    {
        size_t      ci = raw0.find( comment );
        std::string raw = ci != std::string::npos ? raw0.substr( 0, ci ) : raw0;
        std::vector<std::string> kw = RxMatch( raw, R"(^\s*\[([^\]]+)\]\s*(.*)$)", false );

        if( !kw.empty() )
        {
            section = key( kw[1] );
            std::string arg = kw[2];
            arg.erase( arg.find_last_not_of( " \t" ) + 1 );
            std::vector<std::string> aw = words( arg );
            std::string first = aw.empty() ? "" : aw[0];

            if( section == "comment_char" )
            {
                if( !arg.empty() )
                    comment = arg[0];

                section.clear();
                continue;
            }

            if( section == "component" )
            {
                out.components.push_back( IBIS_COMPONENT() );
                out.components.back().name = arg;
                comp = &out.components.back();
            }
            else if( section == "model" )
            {
                out.models.push_back( IBIS_MODEL() );
                out.models.back().name = first;
                model = &out.models.back();
            }
            else if( section == "model_selector" )
            {
                selector = &out.selectors[first];
                selector->clear();
            }
            else if( section == "pin" )
            {
                pinCols.clear();

                for( std::string c : aw )
                {
                    for( char& ch : c )
                        ch = (char) std::tolower( (unsigned char) ch );

                    pinCols.push_back( c );
                }
            }
            else if( section == "voltage_range" && model )
            {
                model->voltageRange = tmm( aw, 0 );
            }
            else if( section == "rising_waveform" && model )
            {
                model->rising++;
            }
            else if( section == "falling_waveform" && model )
            {
                model->falling++;
            }

            continue;
        }

        std::vector<std::string> t = words( raw );

        if( t.empty() )
            continue;

        if( section == "package" && comp )
        {
            std::string k = t[0];

            for( char& c : k )
                c = (char) std::tolower( (unsigned char) c );

            if( k == "r_pkg" )
                comp->R = tmm( t, 1 );
            else if( k == "l_pkg" )
                comp->L = tmm( t, 1 );
            else if( k == "c_pkg" )
                comp->C = tmm( t, 1 );
        }
        else if( section == "pin" && comp && t.size() >= 3 )
        {
            auto col = [&]( const char* n )
            {
                auto it = std::find( pinCols.begin(), pinCols.end(), n );
                return it == pinCols.end() ? NAN : num( t, ( it - pinCols.begin() ) + 1 );
            };

            comp->pins.push_back( { t[0], t[1], t[2], col( "r_pin" ), col( "l_pin" ), col( "c_pin" ) } );
        }
        else if( section == "model_selector" && selector )
        {
            selector->push_back( t[0] );
        }
        else if( section == "model" && model )
        {
            std::string k = key( t[0] );

            if( k == "model_type" )
            {
                std::string rest;

                for( size_t i = 1; i < t.size(); i++ )
                    rest += ( i > 1 ? " " : "" ) + t[i];

                model->type = key( rest );
            }
            else if( k == "c_comp" )
            {
                model->cComp = tmm( t, 1 );
            }
            else if( t.size() >= 2 )
            {
                std::string s1 = t[1];

                if( !s1.empty() && s1[0] == '=' )
                    s1 = s1.substr( 1 );

                double v = s1.empty() ? num( t, 2 ) : num( &s1 );

                if( !std::isnan( v ) )
                    model->params[k] = v;
            }
        }
        else if( model
                 && ( section == "pulldown" || section == "pullup" || section == "gnd_clamp"
                      || section == "power_clamp" ) )
        {
            IBIS_IV e{ num( t, 0 ), tmm( t, 1 ) };

            if( std::isnan( e.V ) )
                continue;

            ( section == "pulldown"    ? model->pulldown
              : section == "pullup"    ? model->pullup
              : section == "gnd_clamp" ? model->gndClamp
                                       : model->powerClamp )
                    .push_back( e );
        }
        else if( section == "ramp" && model )
        {
            std::string k = t[0];

            for( char& c : k )
                c = (char) std::tolower( (unsigned char) c );

            if( k == "dv/dt_r" )
                model->rampR = { dvdt( t, 1 ), dvdt( t, 2 ), dvdt( t, 3 ) };
            else if( k == "dv/dt_f" )
                model->rampF = { dvdt( t, 1 ), dvdt( t, 2 ), dvdt( t, 3 ) };
        }
    }

    return out;
}

} // namespace ANALYSIS
