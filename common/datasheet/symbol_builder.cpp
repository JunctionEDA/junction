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

// The pin classification and the layout follow server/src/parts/tidy.rs (`arrange`), so a symbol made from a
// datasheet looks like a tidied vendor symbol.

#include <datasheet/symbol_builder.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <map>
#include <optional>

namespace DATASHEET
{

namespace
{

const double G = 2.54;
const double CW = 1.2;            // rough advance of one character of the stroke font at 1.27 mm
const double NAME_OFFSET = 1.016;

enum SIDE { LEFT = 0, RIGHT = 1, TOP = 2, BOTTOM = 3, NONE = -1 };

std::string upper( std::string s )
{
    for( char& c : s )
        c = (char) toupper( (unsigned char) c );

    return s;
}

bool startsWith( const std::string& s, const std::string& p )
{
    return s.size() >= p.size() && s.compare( 0, p.size(), p ) == 0;
}

bool endsWith( const std::string& s, const std::string& p )
{
    return s.size() >= p.size() && s.compare( s.size() - p.size(), p.size(), p ) == 0;
}

bool contains( const std::string& s, const std::string& p )
{
    return s.find( p ) != std::string::npos;
}

bool allDigits( const std::string& s )
{
    return !s.empty() && std::all_of( s.begin(), s.end(), []( char c ) { return isdigit( (unsigned char) c ); } );
}

std::string trimEndDigits( std::string s )
{
    while( !s.empty() && isdigit( (unsigned char) s.back() ) )
        s.pop_back();

    return s;
}

/// The name as tidy reads it: overbar markup and leading ~ dropped, upper case.
std::string up( const std::string& n )
{
    std::string s;

    for( size_t i = 0; i < n.size(); i++ )
    {
        if( n[i] == '~' && i + 1 < n.size() && n[i + 1] == '{' )
        {
            i++;
            continue;
        }

        if( n[i] == '}' )
            continue;

        s += n[i];
    }

    size_t k = 0;

    while( k < s.size() && s[k] == '~' )
        k++;

    s = s.substr( k );

    // active low written "RSTn", "INT#", "nRESET": what the pin is for is the rest
    if( s.size() > 2 && ( s.back() == '#' || ( s.back() == 'n' && ( isupper( (unsigned char) s[s.size() - 2] )
                                                                    || isdigit( (unsigned char) s[s.size() - 2] ) ) ) ) )
        s.pop_back();
    else if( s.size() > 2 && s[0] == 'n' && isupper( (unsigned char) s[1] ) && isupper( (unsigned char) s[2] ) )
        s.erase( 0, 1 );

    return upper( s );
}

std::vector<std::string> words( const std::string& n )
{
    std::vector<std::string> out;
    std::string              cur;

    for( char c : n )
    {
        if( c == '-' || c == '/' || c == '_' || c == '(' || c == ')' || c == ' ' || c == ',' || c == '|' || c == '.' )
        {
            if( !cur.empty() )
                out.push_back( cur );

            cur.clear();
        }
        else
        {
            cur += c;
        }
    }

    if( !cur.empty() )
        out.push_back( cur );

    return out;
}

std::string head( const std::string& n )
{
    std::vector<std::string> w = words( n );
    return w.empty() ? std::string() : w[0];
}

bool isNc( const std::string& n )
{
    return n == "NC" || n == "N.C." || n == "N/C" || n == "DNC" || n == "NIC" || n == "RESERVED" || n == "RSVD"
           || startsWith( n, "NC_" ) || ( startsWith( n, "NC" ) && n.size() > 2 && allDigits( n.substr( 2 ) ) );
}

bool isGround( const std::string& n )
{
    std::string base = trimEndDigits( head( n ) );
    static const char* const G_NAMES[] = { "AGND", "DGND", "PGND", "SGND", "EGND", "CGND", "EP", "EPAD", "PAD",
                                           "THERMAL", "0V", "VEE", "V-", "SHIELD", "SHELL", "EH", "MH", "MP", "SH" };

    if( startsWith( base, "GND" ) || startsWith( base, "VSS" ) || contains( base, "GND" ) )
        return true;

    for( const char* g : G_NAMES )
        if( base == g )
            return true;

    return n == "GND(EP)" || contains( n, "EXPOSED" );
}

bool isSupply( const std::string& n )
{
    std::string h = head( n );

    for( const char* p : { "VBAT", "VREF", "VBUS", "VIO", "VREG", "VDDIO", "AVCC", "VIN", "PVIN", "AVIN" } )
        if( startsWith( h, p ) )
            return true;

    for( const char* p : { "3V3", "+3V3", "3.3V", "5V", "+5V", "V3P3" } )
        if( startsWith( n, p ) )
            return true;

    return contains( h, "VDD" ) || contains( h, "VCC" ) || h == "VS" || h == "V+" || h == "VPP" || h == "VSUP"
           || h == "VSYS" || n == "VPWR" || n == "USB_VDD" || n == "ADC_AVDD";
}

bool isPowerMisc( const std::string& n )
{
    std::string h = head( n );

    if( !( startsWith( h, "V" ) && h.size() >= 3 && !isSupply( n ) && !isGround( n ) && !allDigits( h.substr( 1 ) ) ) )
        return false;

    return std::all_of( h.begin(), h.end(), []( char c ) { return isalnum( (unsigned char) c ) || c == '+'; } );
}

std::optional<std::pair<std::string, unsigned>> portOf( const std::string& n )
{
    std::string h = head( n );

    if( h.size() >= 3 && ( h[0] == 'P' || h[0] == 'R' ) && h[1] >= 'A' && h[1] <= 'K' && allDigits( h.substr( 2 ) ) )
        return std::make_pair( h.substr( 0, 2 ), (unsigned) std::stoul( h.substr( 2, 9 ) ) );

    for( const char* p : { "GPIO", "IO", "GP", "PIO" } )
        if( startsWith( h, p ) && allDigits( h.substr( strlen( p ) ) ) )
            return std::make_pair( std::string( "GPIO" ), (unsigned) std::stoul( h.substr( strlen( p ), 9 ) ) );

    std::vector<std::string> w = words( n );

    if( w.size() >= 2 && w[0].size() >= 2 && w[0][0] == 'P' && allDigits( w[0].substr( 1 ) ) && allDigits( w[1] ) )
        return std::make_pair( w[0], (unsigned) std::stoul( w[1].substr( 0, 9 ) ) );

    return std::nullopt;
}

bool hasWord( const std::string& n, std::initializer_list<const char*> set )
{
    for( const std::string& w : words( n ) )
        for( const char* s : set )
            if( w == s )
                return true;

    return false;
}

bool isClock( const std::string& n )
{
    for( const std::string& w : words( n ) )
    {
        for( const char* p : { "OSC", "XTAL", "XIN", "XOUT", "X32" } )
            if( startsWith( w, p ) )
                return true;

        for( const char* s : { "XI", "XO", "XTL", "CLKIN", "HSE", "LSE", "XC1", "XC2", "XL1", "XL2", "XTAL1", "XTAL2" } )
            if( w == s )
                return true;
    }

    return false;
}

bool isControl( const std::string& n )
{
    std::string h = head( n );
    return hasWord( n, { "NRST", "RST", "RESET", "NRESET", "MCLR", "RUN", "CHIP_PU", "BOOT", "BOOT0", "BOOT1", "BOOTSEL",
                         "TESTEN", "TEST", "PWRKEY", "WAKE", "NSLEEP", "SLEEP" } )
           || startsWith( n, "RESET" ) || startsWith( n, "BOOT" ) || h == "EN" || h == "CE" || h == "CHIP"
           || h == "SHDN" || h == "PD" || h == "ON" || h == "STBY" || n == "CHIP_PU" || n == "CHIP_EN";
}

bool isDebug( const std::string& n )
{
    return hasWord( n, { "SWD", "SWDIO", "SWCLK", "SWO", "TCK", "TMS", "TDI", "TDO", "NJTRST", "JTCK", "JTMS", "JTDI",
                         "JTDO" } );
}

bool isUsb( const std::string& n )
{
    std::string h = head( n );

    for( const char* s : { "DP", "DM", "D+", "D-", "DP1", "DP2", "DN1", "DN2", "DM1", "DM2", "UD+", "UD-", "USBDP",
                           "USBDM" } )
        if( h == s )
            return true;

    return startsWith( n, "USB_D" ) || startsWith( n, "USBD" ) || n == "D+" || n == "D-";
}

bool isRf( const std::string& n )
{
    std::string h = head( n );
    return startsWith( h, "RF" ) || startsWith( h, "ANT" ) || h == "LNA_IN" || h == "RFIO";
}

bool isInputName( const std::string& n )
{
    std::string h = head( n );

    if( contains( h, "IN+" ) || contains( h, "IN-" ) || endsWith( h, "IN" ) || startsWith( h, "IN" ) )
        return true;

    for( const std::string& w : words( n ) )
        if( w == "IN" )
            return true;

    for( const char* s : { "RXD", "RX", "RXD0", "RXD1", "DI", "SDI", "MOSI", "D", "SCL", "SCK", "CS", "NCS", "SS", "RS",
                           "STB", "S" } )
        if( h == s )
            return true;

    return false;
}

bool isLineSide( const std::string& n )
{
    std::string h = head( n );

    for( const char* s : { "CANH", "CANL", "CAN", "LIN", "A", "B", "Y", "Z", "TXP", "TXN", "RXP", "RXN", "TD+", "TD-",
                           "RD+", "RD-", "SPLIT", "BUS" } )
        if( h == s )
            return true;

    return false;
}

bool isOutputName( const std::string& n )
{
    std::string h = head( n );

    if( isLineSide( n ) || contains( h, "OUT" ) )
        return true;

    for( const char* s : { "TXD", "TX", "TXD0", "TXD1", "DO", "SDO", "MISO", "R", "INT", "IRQ", "Q", "QB", "Y" } )
        if( h == s )
            return true;

    return false;
}

bool regulator( const std::vector<std::string>& names )
{
    bool out = false, in = false;

    for( const std::string& n : names )
    {
        std::string h = head( n );

        for( const char* s : { "VOUT", "OUT", "VO", "SW", "LX", "PH", "BAT", "VBAT", "OUT1", "OUT2", "VOUT1", "VOUT2",
                               "SW1", "SW2", "LX1", "LX2" } )
            out = out || h == s;

        for( const char* s : { "VIN", "IN", "VI", "PVIN", "AVIN", "VCC", "VDD", "VIN1", "VIN2", "PVDD", "VBUS" } )
            in = in || h == s;

        if( portOf( n ) )
            return false;
    }

    return out && in && names.size() <= 24;
}

struct REG
{
    SIDE        side;
    int         rank;
    const char* key;
};

std::optional<REG> regSide( const std::string& n )
{
    std::string h = trimEndDigits( head( n ) );
    auto        is = [&]( std::initializer_list<const char*> set )
    {
        for( const char* s : set )
            if( h == s )
                return true;

        return false;
    };

    if( is( { "VIN", "IN", "VI", "PVIN", "AVIN", "VCC", "VDD", "PVDD", "VBUS" } ) )
        return REG{ LEFT, 0, "in" };

    if( is( { "EN", "CE", "SHDN", "ON", "MODE", "SYNC", "SS", "TR", "UVLO", "RT", "PROG", "TEMP", "ILIM", "ISET", "NC",
              "CTRL", "STBY", "RUN" } ) )
        return REG{ LEFT, 1, "ctl" };

    if( is( { "VOUT", "OUT", "VO", "BAT", "VBAT" } ) )
        return REG{ RIGHT, 0, "out" };

    if( is( { "SW", "LX", "PH", "BST", "VBST", "BOOT", "CB", "BS" } ) )
        return REG{ RIGHT, 1, "sw" };

    if( is( { "FB", "VFB", "ADJ", "SENSE", "VSENSE", "VOS" } ) )
        return REG{ RIGHT, 2, "fb" };

    if( is( { "PG", "PGOOD", "POK", "CHRG", "STDBY", "FLT", "FAULT", "STAT" } ) )
        return REG{ RIGHT, 3, "status" };

    return std::nullopt;
}

/// Natural order: "PA2" before "PA10".
int natural( const std::string& a, const std::string& b )
{
    auto split = []( const std::string& s )
    {
        std::vector<std::pair<bool, std::string>> out;

        for( char c : s )
        {
            bool d = isdigit( (unsigned char) c );

            if( !out.empty() && out.back().first == d )
                out.back().second += c;
            else
                out.push_back( { d, std::string( 1, c ) } );
        }

        return out;
    };

    auto x = split( a ), y = split( b );

    for( size_t i = 0; i < x.size() && i < y.size(); i++ )
    {
        int o;

        if( x[i].first && y[i].first )
        {
            unsigned long long p = std::stoull( x[i].second.substr( 0, 18 ) ), r = std::stoull( y[i].second.substr( 0, 18 ) );
            o = p < r ? -1 : p > r ? 1 : 0;
        }
        else
        {
            o = x[i].second.compare( y[i].second );
            o = o < 0 ? -1 : o > 0 ? 1 : 0;
        }

        if( o )
            return o;
    }

    return x.size() < y.size() ? -1 : x.size() > y.size() ? 1 : 0;
}

std::string family( const std::string& n )
{
    std::string h = head( n );

    if( h.size() > 1 && isdigit( (unsigned char) h[0] ) && isalpha( (unsigned char) h[1] ) )
        return std::string( "ch" ) + h[0];

    for( const char* p : { "IN", "OUT" } )
    {
        if( startsWith( h, p ) )
        {
            std::string ch = h.substr( strlen( p ) );

            while( !ch.empty() && ( ch.back() == '+' || ch.back() == '-' ) )
                ch.pop_back();

            while( !ch.empty() && ( ch[0] == '+' || ch[0] == '-' ) )
                ch.erase( 0, 1 );

            if( ch.size() == 1 && isalpha( (unsigned char) ch[0] ) )
                return "ch" + ch;
        }
    }

    std::vector<std::string> w = words( n );
    static const char* const BUSES[] = { "QSPI", "OSPI", "SPI", "SPI0", "SPI1", "I2C", "I2C0", "I2C1", "UART", "UART0",
                                         "UART1", "SDIO", "SDMMC", "JTAG", "USB", "ETH", "RMII", "MII", "CAN", "I2S",
                                         "PDM", "ADC", "DAC", "LCD", "CSI", "DSI", "SWD" };

    if( w.size() > 1 )
        for( const char* b : BUSES )
            if( w[0] == b )
                return w[0];

    bool sd = false, clk = false, sck = false, uart = false;

    for( const std::string& x : w )
    {
        sd = sd || ( x.size() == 3 && startsWith( x, "SD" ) && isdigit( (unsigned char) x[2] ) ) || x == "CMD";
        clk = clk || x == "CLK";
        sck = sck || x == "SCK";
        uart = uart || startsWith( x, "TXD" ) || startsWith( x, "RXD" ) || x == "TX" || x == "RX" || x == "RTS"
               || x == "CTS";
    }

    if( sd || ( clk && sck ) )
        return "SDIO";

    if( uart )
        return "UART";

    if( w.size() > 1 )
        return trimEndDigits( w[0] );

    while( !h.empty() && ( isdigit( (unsigned char) h.back() ) || h.back() == '+' || h.back() == '-' ) )
        h.pop_back();

    return h;
}

std::string fnum( double v )
{
    if( !std::isfinite( v ) )
        v = 0;

    char buf[48];
    snprintf( buf, sizeof( buf ), "%.4f", v );
    std::string s = buf;

    while( !s.empty() && s.back() == '0' )
        s.pop_back();

    if( !s.empty() && s.back() == '.' )
        s.pop_back();

    if( s == "-0" )
        s = "0";

    return s;
}

std::string q( const std::string& s )
{
    std::string o = "\"";

    for( char c : s )
    {
        if( c == '"' )
            o += "\\\"";
        else if( c == '\\' )
            o += "\\\\";
        else if( c == '\n' )
            o += "\\n";
        else if( c != '\r' )
            o += c;
    }

    return o + "\"";
}

struct GROUP
{
    std::string         key;
    int                 rank;
    SIDE                side;
    std::vector<size_t> pins;
};

} // anonymous namespace


std::string PinElectricalType( const PIN& aPin )
{
    std::string t = upper( aPin.type );
    std::string n = up( aPin.name );
    t.erase( std::remove( t.begin(), t.end(), ' ' ), t.end() );

    // already KiCad's word (the wizard's pin grid)
    for( const char* k : { "input", "output", "bidirectional", "tri_state", "passive", "free", "unspecified",
                           "power_in", "power_out", "open_collector", "open_emitter", "no_connect" } )
        if( aPin.type == k )
            return k;

    if( isNc( n ) || t == "NC" || t == "N/C" )
        return "no_connect";

    if( t == "I/O" || t == "IO" || t == "B" || t == "BI" || t == "BIDIR" || t == "IN/OUT" || contains( t, "I/O" )
        || t == "FT" || t == "TT" || t == "DIO" )
        return "bidirectional";

    if( t == "OD" || contains( t, "OPENDRAIN" ) || t == "O/OD" )
        return "open_collector";

    if( t == "P" || t == "S" || t == "PWR" || t == "POWER" || t == "SUPPLY" || t == "G" || t == "GND" || t == "GROUND"
        || t == "PI" || t == "P/I" )
        return "power_in";

    if( t == "PO" || t == "P/O" )
        return "power_out";

    if( t == "I" || t == "IN" || t == "INPUT" || t == "DI" || t == "AI" || t == "I(A)" || startsWith( t, "I(" ) )
        return "input";

    if( t == "O" || t == "OUT" || t == "OUTPUT" || t == "DO" || t == "AO" || startsWith( t, "O(" ) )
        return "output";

    if( t == "A" || t == "AIO" || t == "ANALOG" || t == "AN" )
        return "passive";

    // the name alone
    if( isGround( n ) || isSupply( n ) )
        return "power_in";

    if( portOf( n ) )
        return "bidirectional";

    if( isControl( n ) && !portOf( n ) )
        return "input";

    return "passive";
}


PIN_LAYOUT LayoutPins( const std::vector<PIN>& pins, const LAYOUT_OPTIONS& aOptions )
{
    std::vector<std::string> names;
    std::vector<std::string> etypes;

    for( const PIN& p : pins )
    {
        names.push_back( up( p.name ) );
        etypes.push_back( PinElectricalType( p ) );
    }

    bool                reg = regulator( names );
    bool                anyPort = false;

    for( const std::string& n : names )
        anyPort = anyPort || portOf( n ).has_value();

    std::vector<GROUP> groups;
    std::vector<SIDE>  pref( pins.size(), NONE );

    auto add = [&]( const std::string& key, int rank, SIDE side, size_t i )
    {
        for( GROUP& g : groups )
        {
            if( g.key == key )
            {
                g.pins.push_back( i );
                return;
            }
        }

        groups.push_back( { key, rank, side, { i } } );
    };

    for( size_t i = 0; i < names.size(); i++ )
    {
        const std::string& n = names[i];
        const std::string& et = etypes[i];

        if( isNc( n ) || et == "no_connect" )
        {
            add( "nc", 9, NONE, i );
        }
        else if( isGround( n ) )
        {
            add( "gnd", 0, BOTTOM, i );
        }
        else if( reg && regSide( n ) )
        {
            REG r = *regSide( n );
            add( std::string( "reg:" ) + r.key, r.rank, r.side, i );
        }
        else if( n == "VREF" && !anyPort )
        {
            pref[i] = RIGHT;
            add( "f:VREF", 5, RIGHT, i );
        }
        else if( isSupply( n ) || ( et == "power_in" && !startsWith( n, "P" ) ) )
        {
            add( "vcc", 0, TOP, i );
        }
        else if( isControl( n ) && ( !portOf( n ) || startsWith( head( n ), "BOOT" ) || contains( n, "BOOT" ) ) )
        {
            add( "ctl", 0, LEFT, i );
        }
        else if( isClock( n ) )
        {
            add( "clk", 1, LEFT, i );
        }
        else if( isDebug( n ) && !portOf( n ) )
        {
            add( "dbg", 2, LEFT, i );
        }
        else if( isRf( n ) )
        {
            add( "rf", 7, RIGHT, i );
        }
        else if( auto port = portOf( n ) )
        {
            add( "port:" + port->first, 4, NONE, i );
        }
        else if( isUsb( n ) )
        {
            add( "usb", 6, RIGHT, i );
        }
        else if( isPowerMisc( n ) || startsWith( head( n ), "SW" ) || startsWith( head( n ), "LX" ) )
        {
            // a converter's switch nodes and outputs go right, its sense and bias pins left
            std::string h = head( n );
            bool        out = et == "output" || et == "power_out" || contains( h, "LX" ) || startsWith( h, "SW" )
                       || startsWith( h, "VSW" );

            if( out )
                add( "pwrout", 6, RIGHT, i );
            else
                add( "pwrmisc", 8, LEFT, i );
        }
        else
        {
            std::string fam = family( n );
            SIDE        side = NONE;

            if( et == "input" )
                side = LEFT;
            else if( et == "output" || et == "power_out" || et == "open_collector" )
                side = RIGHT;
            else if( isOutputName( n ) && !isInputName( n ) )
                side = RIGHT;
            else if( isInputName( n ) )
                side = LEFT;

            pref[i] = side;
            bool        ch = startsWith( fam, "ch" );
            std::string key = ch ? fam + ":" + std::to_string( (int) side ) : "f:" + fam;
            add( key, 5, ch ? side : LEFT, i );
        }
    }

    for( GROUP& g : groups )
    {
        if( !startsWith( g.key, "f:" ) )
            continue;

        SIDE first = pref[g.pins[0]];
        bool same = std::all_of( g.pins.begin(), g.pins.end(), [&]( size_t i ) { return pref[i] == first; } );
        g.side = same ? first : NONE;
    }

    for( GROUP& g : groups )
    {
        const std::string key = g.key;
        std::stable_sort( g.pins.begin(), g.pins.end(),
                          [&]( size_t a, size_t b )
                          {
                              const std::string &na = names[a], &nb = names[b];

                              if( startsWith( key, "port:" ) )
                              {
                                  auto pa = portOf( na ), pb = portOf( nb );
                                  unsigned ka = pa ? pa->second : 0, kb = pb ? pb->second : 0;

                                  if( ka != kb )
                                      return ka < kb;

                                  return natural( pins[a].number, pins[b].number ) < 0;
                              }

                              if( key == "clk" )
                              {
                                  auto base = []( std::string s )
                                  {
                                      for( const char* f : { "OUT", "IN" } )
                                          for( size_t p; ( p = s.find( f ) ) != std::string::npos; )
                                              s.erase( p, strlen( f ) );

                                      for( size_t p; ( p = s.find( "XO" ) ) != std::string::npos; )
                                          s.replace( p, 2, "X" );

                                      for( size_t p; ( p = s.find( "XI" ) ) != std::string::npos; )
                                          s.replace( p, 2, "X" );

                                      return s;
                                  };

                                  int o = natural( base( na ), base( nb ) );
                                  return o ? o < 0 : natural( na, nb ) < 0;
                              }

                              if( key == "gnd" )
                              {
                                  auto ep = []( const std::string& n )
                                  {
                                      return startsWith( n, "EP" ) || contains( n, "PAD" ) || startsWith( n, "SH" )
                                             || n == "EH" || n == "MH" || contains( n, "EXPOSED" );
                                  };

                                  if( ep( na ) != ep( nb ) )
                                      return !ep( na );

                                  int o = natural( na, nb );
                                  return o ? o < 0 : natural( pins[a].number, pins[b].number ) < 0;
                              }

                              if( startsWith( key, "ch" ) )
                              {
                                  auto r = []( const std::string& n )
                                  {
                                      return contains( n, "IN+" ) || endsWith( n, "+" ) ? 0
                                             : contains( n, "IN-" ) || endsWith( n, "-" ) ? 1 : 2;
                                  };

                                  if( r( na ) != r( nb ) )
                                      return r( na ) < r( nb );

                                  return natural( na, nb ) < 0;
                              }

                              int o = natural( na, nb );
                              return o ? o < 0 : natural( pins[a].number, pins[b].number ) < 0;
                          } );
    }

    // supply and ground pins of one name stack into one place: (visible pin, hidden ones)
    std::vector<std::vector<size_t>> stacked;
    std::vector<size_t>              slotOf( pins.size(), SIZE_MAX );

    for( const GROUP& g : groups )
    {
        bool stack = aOptions.stack && ( g.key == "vcc" || g.key == "gnd" );

        for( size_t i : g.pins )
        {
            if( stack )
            {
                auto it = std::find_if( stacked.begin(), stacked.end(),
                                        [&]( const std::vector<size_t>& s ) { return names[s[0]] == names[i]; } );

                if( it != stacked.end() )
                {
                    it->push_back( i );
                    slotOf[i] = it - stacked.begin();
                    continue;
                }
            }

            slotOf[i] = stacked.size();
            stacked.push_back( { i } );
        }
    }

    auto slots = [&]( const GROUP& g )
    {
        std::vector<size_t> v;

        for( size_t i : g.pins )
            if( std::find( v.begin(), v.end(), slotOf[i] ) == v.end() )
                v.push_back( slotOf[i] );

        return v;
    };

    struct PLACED
    {
        GROUP               g;
        std::vector<size_t> s;
    };

    std::vector<PLACED> placed, freeGroups;

    for( GROUP& g : groups )
    {
        if( g.side != NONE )
            placed.push_back( { g, slots( g ) } );
        else
            freeGroups.push_back( { g, slots( g ) } );
    }

    auto count = [&]( SIDE side )
    {
        size_t sum = 0, n = 0;

        for( const PLACED& p : placed )
        {
            if( p.g.side == side )
            {
                sum += p.s.size();
                n++;
            }
        }

        return sum + ( n ? n - 1 : 0 );
    };

    // a unit of its own: a long row of supplies or grounds stands up as a column instead
    if( aOptions.unit )
    {
        for( PLACED& p : placed )
        {
            if( p.g.key == "vcc" && p.g.side == TOP && p.s.size() > 8 )
                p.g.side = LEFT;
            else if( p.g.key == "gnd" && p.g.side == BOTTOM && p.s.size() > 8 )
                p.g.side = RIGHT;
        }
    }

    std::stable_sort( freeGroups.begin(), freeGroups.end(),
                      []( const PLACED& a, const PLACED& b )
                      {
                          if( a.g.rank != b.g.rank )
                              return a.g.rank < b.g.rank;

                          return natural( a.g.key, b.g.key ) < 0;
                      } );

    size_t totalFree = 0;

    for( const PLACED& f : freeGroups )
        totalFree += f.s.size();

    for( PLACED& f : freeGroups )
    {
        size_t l = count( LEFT ), r = count( RIGHT );
        size_t target = ( l + r + totalFree + 1 ) / 2;
        SIDE   shortSide = l <= r ? LEFT : RIGHT;
        size_t shortN = l <= r ? l : r;

        if( startsWith( f.g.key, "port:" ) && shortN + 1 + f.s.size() > target + 4 && f.s.size() > 8 )
        {
            size_t room = target > shortN + 1 ? target - ( shortN + 1 ) : 0;
            room = std::clamp( room, (size_t) 4, f.s.size() - 4 );
            PLACED a = f, b = f;
            a.g.side = shortSide;
            a.s.assign( f.s.begin(), f.s.begin() + room );
            b.g.side = shortSide == LEFT ? RIGHT : LEFT;
            b.g.key += "#2";
            b.s.assign( f.s.begin() + room, f.s.end() );
            placed.push_back( a );
            placed.push_back( b );
        }
        else
        {
            f.g.side = f.g.key == "nc" ? ( l <= r ? LEFT : RIGHT ) : shortSide;
            placed.push_back( f );
        }
    }

    // a unit of its own: whole groups move to the shorter side while that evens the sides out, then the longest
    // group of a side still much longer is cut in two
    if( aOptions.unit )
    {
        for( int guard = 0; guard < 64; guard++ )
        {
            size_t l = count( LEFT ), r = count( RIGHT );
            SIDE   longSide = l >= r ? LEFT : RIGHT;
            size_t diff = l >= r ? l - r : r - l;
            int    best = -1;
            size_t bestDiff = diff;

            for( size_t k = 0; k < placed.size(); k++ )
            {
                if( placed[k].g.side != longSide )
                    continue;

                size_t n = placed[k].s.size() + 1;
                size_t nl = longSide == LEFT ? l - std::min( l, n ) : l + n;
                size_t nr = longSide == RIGHT ? r - std::min( r, n ) : r + n;
                size_t d = nl >= nr ? nl - nr : nr - nl;

                if( d < bestDiff )
                {
                    best = (int) k;
                    bestDiff = d;
                }
            }

            if( best < 0 )
                break;

            placed[best].g.side = longSide == LEFT ? RIGHT : LEFT;
        }

        size_t l = count( LEFT ), r = count( RIGHT );

        if( ( l > r ? l - r : r - l ) > 6 )
        {
            SIDE longSide = l > r ? LEFT : RIGHT;
            int  big = -1;

            for( size_t k = 0; k < placed.size(); k++ )
                if( placed[k].g.side == longSide && ( big < 0 || placed[k].s.size() > placed[big].s.size() ) )
                    big = (int) k;

            size_t move = ( ( l > r ? l - r : r - l ) ) / 2;

            if( big >= 0 && placed[big].s.size() > 8 && move >= 2 && move < placed[big].s.size() )
            {
                PLACED b = placed[big];
                b.g.side = longSide == LEFT ? RIGHT : LEFT;
                b.g.key += "#2";
                b.s.assign( placed[big].s.end() - move, placed[big].s.end() );
                placed[big].s.resize( placed[big].s.size() - move );
                placed.push_back( b );
            }
        }
    }

    typedef std::vector<std::pair<std::string, size_t>> STARTS;
    const size_t EMPTY = SIZE_MAX;

    auto column = [&]( SIDE side, const STARTS& align, STARTS* starts )
    {
        std::vector<const PLACED*> gs;

        for( const PLACED& p : placed )
            if( p.g.side == side )
                gs.push_back( &p );

        std::stable_sort( gs.begin(), gs.end(), []( const PLACED* a, const PLACED* b ) { return a->g.rank < b->g.rank; } );
        std::vector<size_t> out;
        bool                haveLast = false;
        int                 lastRank = 0;
        size_t              lastN = 0;

        for( const PLACED* p : gs )
        {
            auto lone = []( int r, size_t n ) { return r == 5 && n == 1; };
            bool tight = haveLast && lone( lastRank, lastN ) && lone( p->g.rank, p->s.size() );

            if( !out.empty() && !tight && side != TOP && side != BOTTOM )
                out.push_back( EMPTY );

            std::string rightKey = ":" + std::to_string( (int) RIGHT ), leftKey = ":" + std::to_string( (int) LEFT );

            if( startsWith( p->g.key, "ch" ) && endsWith( p->g.key, rightKey ) )
            {
                std::string ch = p->g.key.substr( 0, p->g.key.size() - rightKey.size() );

                for( const auto& [k, row] : align )
                {
                    if( k == ch + leftKey )
                    {
                        while( out.size() < row )
                            out.push_back( EMPTY );
                    }
                }
            }

            haveLast = true;
            lastRank = p->g.rank;
            lastN = p->s.size();

            if( starts )
                starts->push_back( { p->g.key, out.size() } );

            out.insert( out.end(), p->s.begin(), p->s.end() );
        }

        return out;
    };

    STARTS              lstarts;
    std::vector<size_t> left = column( LEFT, {}, &lstarts );
    std::vector<size_t> right = column( RIGHT, lstarts, nullptr );
    std::vector<size_t> top = column( TOP, {}, nullptr );
    std::vector<size_t> bottom = column( BOTTOM, {}, nullptr );

    auto nameLen = [&]( size_t s ) -> double
    {
        const std::string& n = pins[stacked[s][0]].name;

        if( n.empty() || n == "~" )
            return 0;

        std::string plain;

        for( size_t i = 0; i < n.size(); i++ )
        {
            if( n[i] == '~' && i + 1 < n.size() && n[i + 1] == '{' )
            {
                i++;
                continue;
            }

            if( n[i] != '}' )
                plain += n[i];
        }

        size_t chars = 0;

        for( unsigned char c : plain )
            if( ( c & 0xC0 ) != 0x80 )
                chars++;

        return chars * CW;
    };

    auto widest = [&]( const std::vector<size_t>& col )
    {
        double w = 0;

        for( size_t s : col )
            if( s != EMPTY )
                w = std::max( w, nameLen( s ) );

        return w;
    };

    double wl = widest( left ), wr = widest( right ), dt = widest( top ), db = widest( bottom );
    size_t numlen = 1;

    for( const PIN& p : pins )
        numlen = std::max( numlen, p.number.size() );

    double plen = numlen > 3 ? 5.08 : numlen > 2 ? 3.81 : G;
    auto   snapUp = []( double v, double step ) { return std::ceil( v / step - 1e-9 ) * step; };
    auto   lrNameW = []( double w ) { return w > 0 ? w + NAME_OFFSET : 0.0; };
    auto   span = []( size_t n ) { return n == 0 ? 0.0 : ( n - 1 ) * G; };
    size_t nt = top.size(), nb = bottom.size();
    double sideNeed = lrNameW( wl ) + lrNameW( wr ) + G;
    auto   clearW = [&]( size_t n )
    {
        return n == 0 ? 0.0 : 2.0 * std::max( lrNameW( wl ), lrNameW( wr ) ) + span( n ) + 2.0 * 3.2;
    };
    double baseW = std::max( { sideNeed, span( nt ) + 2 * G, span( nb ) + 2 * G, 5.08 * 2 } );
    size_t rows = std::max( left.size(), right.size() );
    bool   hasSides = rows > 0;
    auto   vert = [&]( double d ) { return snapUp( d + NAME_OFFSET + 1.27, G ); };
    double w = baseW, topM = G, botM = G;

    for( int k = 0; k < 2; k++ )
    {
        size_t n = k == 0 ? nt : nb;
        double d = k == 0 ? dt : db;

        if( n == 0 || !hasSides )
            continue;

        double widen = std::max( 0.0, clearW( n ) - w );
        double lower = std::max( 0.0, vert( d ) - G );

        if( widen <= lower * 0.5 )
            w = std::max( w, clearW( n ) );
        else if( k == 0 )
            topM = vert( d );
        else
            botM = vert( d );
    }

    if( !hasSides )
    {
        topM = std::max( vert( dt ), G );
        botM = std::max( vert( db ), G );
    }

    w = snapUp( w, 2 * G );
    double h = snapUp( topM + span( std::max( rows, (size_t) 1 ) ) + botM, G );
    double x0 = -w / 2, x1 = w / 2;
    double y1 = snapUp( h / 2, G );
    double y0 = y1 - h;
    double bb[4] = { x0, y0, x1, y1 };

    PIN_LAYOUT out;
    out.x0 = x0;
    out.y0 = y0;
    out.x1 = x1;
    out.y1 = y1;

    auto emit = [&]( size_t s, double x, double y, int angle )
    {
        for( size_t k = 0; k < stacked[s].size(); k++ )
            out.pins.push_back( { stacked[s][k], x, y, angle, plen, k > 0 } );

        bb[0] = std::min( bb[0], x );
        bb[1] = std::min( bb[1], y );
        bb[2] = std::max( bb[2], x );
        bb[3] = std::max( bb[3], y );
    };

    double ystart = y1 - topM;

    for( size_t r = 0; r < left.size(); r++ )
        if( left[r] != EMPTY )
            emit( left[r], x0 - plen, ystart - r * G, 0 );

    for( size_t r = 0; r < right.size(); r++ )
        if( right[r] != EMPTY )
            emit( right[r], x1 + plen, ystart - r * G, 180 );

    auto rowX = [&]( size_t n, size_t k ) { return std::round( ( -span( n ) / 2 ) / G ) * G + k * G; };

    for( size_t k = 0; k < top.size(); k++ )
        emit( top[k], rowX( nt, k ), y1 + plen, 270 );

    for( size_t k = 0; k < bottom.size(); k++ )
        emit( bottom[k], rowX( nb, k ), y0 - plen, 90 );

    std::copy( bb, bb + 4, out.bbox );
    return out;
}


std::string BuildSymbol( const SYMBOL_SPEC& aSpec )
{
    const std::vector<PIN>&  pins = aSpec.pins;
    PIN_LAYOUT               L = LayoutPins( pins );
    std::vector<std::string> etypes;

    for( const PIN& p : pins )
        etypes.push_back( PinElectricalType( p ) );

    double      x0 = L.x0, y0 = L.y0, x1 = L.x1, y1 = L.y1;
    const double* bb = L.bbox;
    std::string name = aSpec.name.empty() ? std::string( "PART" ) : aSpec.name;
    std::string body = "\t\t(symbol " + q( name + "_0_1" ) + "\n\t\t\t(rectangle (start " + fnum( x0 ) + " " + fnum( y1 )
                       + ") (end " + fnum( x1 ) + " " + fnum( y0 )
                       + ") (stroke (width 0.254) (type default)) (fill (type background)))\n\t\t)\n";
    std::string pinText;

    for( const PLACED_PIN& pp : L.pins )
    {
        const PIN&  p = pins[pp.pin];
        std::string et = pp.stacked && etypes[pp.pin] != "no_connect" ? "passive" : etypes[pp.pin];
        pinText += "\t\t\t(pin " + et + " line (at " + fnum( pp.x ) + " " + fnum( pp.y ) + " " + std::to_string( pp.angle )
                   + ") (length " + fnum( pp.length ) + ")" + ( pp.stacked ? " (hide yes)" : "" ) + " (name "
                   + q( p.name.empty() ? "~" : p.name ) + " (effects (font (size 1.27 1.27)))) (number "
                   + q( p.number.empty() ? "~" : p.number ) + " (effects (font (size 1.27 1.27)))))\n";
    }

    // Reference above the body's top left, Value below its bottom left, the rest hidden
    auto prop = [&]( const std::string& key, const std::string& value, double x, double y, const char* justify,
                     bool hide )
    {
        return "\t\t(property " + q( key ) + " " + q( value ) + " (at " + fnum( x ) + " " + fnum( y )
               + " 0) (effects (font (size 1.27 1.27))" + ( *justify ? std::string( " (justify " ) + justify + ")" : "" )
               + ( hide ? " (hide yes)" : "" ) + "))\n";
    };

    double      ty = std::ceil( ( bb[3] + 1.27 ) / 1.27 - 1e-9 ) * 1.27;
    double      by = std::floor( ( bb[1] - 1.27 ) / 1.27 + 1e-9 ) * 1.27;
    std::string out = "\t(symbol " + q( name ) + " (exclude_from_sim no) (in_bom yes) (on_board yes)\n";
    out += prop( "Reference", aSpec.reference.empty() ? "U" : aSpec.reference, x0, ty, "left bottom", false );
    out += prop( "Value", name, x0, by, "left top", false );
    out += prop( "Footprint", aSpec.footprint, 0, 0, "", true );
    out += prop( "Datasheet", aSpec.datasheet, 0, 0, "", true );
    out += prop( "Description", aSpec.description, 0, 0, "", true );

    if( !aSpec.keywords.empty() )
        out += prop( "ki_keywords", aSpec.keywords, 0, 0, "", true );

    if( !aSpec.fpFilter.empty() )
        out += prop( "ki_fp_filters", aSpec.fpFilter, 0, 0, "", true );

    out += body;
    out += "\t\t(symbol " + q( name + "_1_1" ) + "\n" + pinText + "\t\t)\n";
    out += "\t)\n";
    return out;
}


std::string BuildSymbolLibrary( const SYMBOL_SPEC& aSpec )
{
    return "(kicad_symbol_lib (version 20241209) (generator \"junction\") (generator_version \"10.99\")\n"
           + BuildSymbol( aSpec ) + ")\n";
}

namespace
{

/// A memory data pin (DDR, LPDDR, HBM-less SDRAM): DQ7, DQL3, DQS0_t, LDQS#, DM1, DMI0, UDM, DBI0, RDQS.
bool isMemData( const std::string& h )
{
    auto digitsAfter = []( const std::string& s, size_t k ) { return k < s.size() && allDigits( s.substr( k ) ); };

    if( startsWith( h, "DQS" ) || h == "LDQS" || h == "UDQS" || h == "RDQS" || startsWith( h, "DQSL" )
        || startsWith( h, "DQSU" ) )
        return true;

    if( startsWith( h, "DQ" ) && ( digitsAfter( h, 2 ) || ( h.size() > 3 && ( h[2] == 'L' || h[2] == 'U' ) && digitsAfter( h, 3 ) ) ) )
        return true;

    return h == "DM" || h == "LDM" || h == "UDM" || h == "DML" || h == "DMU" || h == "DMI" || ( startsWith( h, "DMI" ) && digitsAfter( h, 3 ) )
           || ( startsWith( h, "DM" ) && digitsAfter( h, 2 ) ) || ( startsWith( h, "DBI" ) && ( h.size() == 3 || digitsAfter( h, 3 ) ) );
}

/// A memory command, address or clock pin: CA3, A12, BA1, BG0, CK_t, CKE0, CS1, ODT, RAS, CAS, WE, ACT, PAR, ZQ, RESET.
bool isMemCa( const std::string& h )
{
    auto numbered = [&]( const char* p )
    {
        size_t k = strlen( p );
        return startsWith( h, p ) && ( h.size() == k || allDigits( h.substr( k ) ) );
    };

    for( const char* p : { "CA", "A", "BA", "BG", "CKE", "CK", "CS", "ODT", "ZQ", "CID" } )
        if( numbered( p ) )
            return true;

    for( const char* w : { "RAS", "CAS", "WE", "ACT", "PAR", "ALERT", "RESET", "RST", "TEN", "CKB", "CLK", "MIRROR" } )
        if( h == w )
            return true;

    return false;
}

/// The channel letter a memory or multi-channel part writes at the end: "DQ3_A", "CK_t_B".
std::string channelOf( const std::string& aRaw )
{
    std::vector<std::string> w = words( aRaw );

    if( w.size() >= 2 && w.back().size() == 1 && w.back()[0] >= 'A' && w.back()[0] <= 'D' )
        return w.back();

    return std::string();
}

/// An FPGA bank, Xilinx style ("IO_L3P_T0_DQS_34", "IO_0_14", "MGTPTXP0_216"): the number after the last underscore.
std::string bankOf( const std::string& n )
{
    if( !( startsWith( n, "IO_" ) || startsWith( n, "MGT" ) ) )
        return std::string();

    size_t u = n.rfind( '_' );

    if( u == std::string::npos || u + 1 >= n.size() || !allDigits( n.substr( u + 1 ) ) )
        return std::string();

    return n.substr( u + 1 );
}

struct BLOCK
{
    std::string         key;
    std::string         name;
    int                 rank;
    std::vector<size_t> pins;
};

} // anonymous namespace


std::vector<UNIT_PLAN> PlanUnits( const std::vector<PIN>& aPins, size_t aMaxPins )
{
    size_t maxPins = aMaxPins ? std::max( aMaxPins, (size_t) 8 ) : 64;
    std::vector<std::string> names, etypes;

    for( const PIN& p : aPins )
    {
        names.push_back( up( p.name ) );
        etypes.push_back( PinElectricalType( p ) );
    }

    // memory: eight data pins or more
    size_t dq = 0;

    for( const std::string& n : names )
        dq += isMemData( head( n ) ) ? 1 : 0;

    bool memory = dq >= 8;

    // channels only count when several pins carry them
    std::map<std::string, size_t> chCount;

    for( const PIN& p : aPins )
    {
        std::string c = channelOf( p.name );

        if( !c.empty() )
            chCount[c]++;
    }

    auto channel = [&]( size_t i )
    {
        std::string c = channelOf( aPins[i].name );
        return !c.empty() && chCount[c] >= 4 && chCount.size() >= 2 ? c : std::string();
    };

    std::vector<BLOCK> blocks;

    auto add = [&]( const std::string& key, const std::string& name, int rank, size_t i )
    {
        for( BLOCK& b : blocks )
        {
            if( b.key == key )
            {
                b.pins.push_back( i );
                return;
            }
        }

        blocks.push_back( { key, name, rank, { i } } );
    };

    for( size_t i = 0; i < aPins.size(); i++ )
    {
        const std::string& n = names[i];
        const std::string& et = etypes[i];
        std::string        h = head( n );
        std::string        ch = channel( i );
        std::string        sfx = ch.empty() ? std::string() : " " + ch;

        if( isNc( n ) || et == "no_connect" || h == "DNU" || h == "RFU" || startsWith( n, "DNU" ) || startsWith( n, "RFU" ) )
            add( "nc", "NC/DNU", 90, i );
        else if( isGround( n ) )
            add( "gnd", "Ground", 81, i );
        else if( isSupply( n ) || ( et == "power_in" && !portOf( n ) ) )
            add( "pwr", "Power", 80, i );
        else if( memory && isMemData( h ) )
            add( "data" + ch, "Data" + sfx, 10, i );
        else if( memory && isMemCa( h ) )
            add( "ca" + ch, "CA/Clock" + sfx, 11, i );
        else if( std::string bank = bankOf( n ); !bank.empty() )
            add( ( startsWith( n, "MGT" ) ? "mgt" : "bank" ) + bank, ( startsWith( n, "MGT" ) ? "Transceivers " : "Bank " ) + bank,
                 startsWith( n, "MGT" ) ? 21 : 20, i );
        else if( auto port = portOf( n ) )
        {
            std::string pn = port->first;
            std::string title = pn == "GPIO" ? std::string( "GPIO" ) : "Port " + pn.substr( 1 );
            add( "port:" + pn, title, 30, i );
        }
        else if( isControl( n ) )
            add( "ctl", "Control", 60, i );
        else if( isClock( n ) )
            add( "clk", "Clock", 61, i );
        else if( isDebug( n ) )
            add( "dbg", "Debug", 62, i );
        else if( isUsb( n ) )
            add( "usb", "USB", 50, i );
        else if( isRf( n ) )
            add( "rf", "RF", 51, i );
        else
        {
            std::vector<std::string> w = words( n );
            std::string              bus;
            static const char* const BUSES[] = { "QSPI", "OSPI", "SPI", "I2C", "UART", "USART", "SDIO", "SDMMC", "SD",
                                                 "EMMC", "JTAG", "ETH", "RMII", "RGMII", "MII", "CAN", "FDCAN", "I2S",
                                                 "SAI", "PDM", "ADC", "DAC", "LCD", "CSI", "DSI", "MIPI", "HDMI", "PCIE",
                                                 "SATA", "DDR", "FMC", "LVDS", "SPDIF", "PWM", "TIM" };

            if( w.size() > 1 )
                for( const char* b : BUSES )
                    if( trimEndDigits( w[0] ) == b )
                        bus = w[0];

            if( !bus.empty() )
                add( "bus:" + bus, bus, 40, i );
            else
                add( "sig" + ch, "Signals" + sfx, 70, i );
        }
    }

    auto find = [&]( const std::string& key ) -> BLOCK*
    {
        for( BLOCK& b : blocks )
            if( b.key == key )
                return &b;

        return nullptr;
    };

    auto merge = [&]( BLOCK* into, BLOCK* from )
    {
        into->pins.insert( into->pins.end(), from->pins.begin(), from->pins.end() );
        from->pins.clear();
    };

    // a memory's shared pins (RESET, ZQ) go with the first channel's command / address
    for( const char* kind : { "ca", "data" } )
    {
        BLOCK* shared = find( kind );

        if( !shared || shared->pins.size() >= 4 )
            continue;

        for( BLOCK& b : blocks )
        {
            if( &b != shared && b.rank == 11 && !b.pins.empty() )
            {
                merge( &b, shared );
                break;
            }
        }
    }

    // the small ports, buses, control, clock, debug, USB, RF and odd signals share one "Control" unit
    {
        std::vector<size_t> small;

        for( size_t k = 0; k < blocks.size(); k++ )
            if( blocks[k].rank >= 30 && blocks[k].rank < 80 && blocks[k].pins.size() < 4 )
                small.push_back( k );

        if( small.size() >= 2 )
        {
            BLOCK misc{ "misc", "Control", 65, {} };

            for( size_t k : small )
            {
                misc.pins.insert( misc.pins.end(), blocks[k].pins.begin(), blocks[k].pins.end() );
                blocks[k].pins.clear();
            }

            blocks.push_back( misc );
        }
    }

    // power and ground in one unit while that stays short, as KiCad's MCU symbols have them
    BLOCK* pwr = find( "pwr" );
    BLOCK* gnd = find( "gnd" );

    if( pwr && gnd && pwr->pins.size() + gnd->pins.size() <= 24 )
        merge( pwr, gnd );

    // a few unconnected pins go with the power pins (or the last unit) rather than make a unit of their own
    if( BLOCK* nc = find( "nc" ); nc && nc->pins.size() < 4 )
    {
        BLOCK* home = pwr && !pwr->pins.empty() ? pwr : gnd && !gnd->pins.empty() ? gnd : nullptr;

        if( !home )
        {
            for( BLOCK& b : blocks )
                if( &b != nc && !b.pins.empty() && ( !home || b.rank > home->rank ) )
                    home = &b;
        }

        if( home )
            merge( home, nc );
    }

    // a lone tiny unit joins its nearest neighbour by rank
    for( BLOCK& b : blocks )
    {
        if( b.pins.empty() || b.pins.size() >= 2 || b.rank >= 80 )
            continue;

        BLOCK* best = nullptr;

        for( BLOCK& o : blocks )
            if( &o != &b && !o.pins.empty() && o.rank < 80 && ( !best || std::abs( o.rank - b.rank ) < std::abs( best->rank - b.rank ) ) )
                best = &o;

        if( best )
            merge( best, &b );
    }

    std::stable_sort( blocks.begin(), blocks.end(),
                      []( const BLOCK& a, const BLOCK& b )
                      {
                          // a channel's data then its command / address, channel by channel
                          if( a.rank / 10 == 1 && b.rank / 10 == 1 )
                          {
                              std::string ca = a.key.substr( a.key.find_first_not_of( "abcdt" ) == std::string::npos ? a.key.size() : a.key.find_first_not_of( "abcdt" ) );
                              std::string cb = b.key.substr( b.key.find_first_not_of( "abcdt" ) == std::string::npos ? b.key.size() : b.key.find_first_not_of( "abcdt" ) );

                              if( ca != cb )
                                  return ca < cb;
                          }

                          if( a.rank != b.rank )
                              return a.rank < b.rank;

                          return natural( a.key, b.key ) < 0;
                      } );

    std::vector<UNIT_PLAN> out;

    for( BLOCK& b : blocks )
    {
        if( b.pins.empty() )
            continue;

        std::stable_sort( b.pins.begin(), b.pins.end(),
                          [&]( size_t x, size_t y )
                          {
                              int o = natural( names[x], names[y] );
                              return o ? o < 0 : natural( aPins[x].number, aPins[y].number ) < 0;
                          } );

        size_t parts = ( b.pins.size() + maxPins - 1 ) / maxPins;
        size_t each = ( b.pins.size() + parts - 1 ) / parts;

        for( size_t k = 0; k < parts; k++ )
        {
            UNIT_PLAN u;
            u.name = parts > 1 ? b.name + " " + std::to_string( k + 1 ) : b.name;
            u.pins.assign( b.pins.begin() + k * each, b.pins.begin() + std::min( b.pins.size(), ( k + 1 ) * each ) );

            if( !u.pins.empty() )
                out.push_back( u );
        }
    }

    // the same name twice (two "Signals" blocks merged away) gets numbered
    std::map<std::string, int> seen;

    for( UNIT_PLAN& u : out )
        seen[u.name]++;

    std::map<std::string, int> nth;

    for( UNIT_PLAN& u : out )
        if( seen[u.name] > 1 )
            u.name += " " + std::to_string( ++nth[u.name] );

    return out;
}


} // namespace DATASHEET
