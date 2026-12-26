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

#include <symbol_split_units.h>

#include <datasheet/symbol_builder.h>
#include <json_common.h>
#include <lib_symbol.h>
#include <richio.h>
#include <sch_field.h>
#include <sch_io/kicad_sexpr/sch_io_kicad_sexpr.h>
#include <sch_pin.h>
#include <sch_shape.h>
#include <sch_file_versions.h>

#include <algorithm>
#include <cmath>
#include <map>
#include <set>
#include <tuple>

namespace
{

int iu( double aMm )
{
    return KiROUND( schIUScale.mmToIU( aMm ) );
}


PIN_ORIENTATION orientationOf( int aAngle )
{
    switch( aAngle )
    {
    case 90:  return PIN_ORIENTATION::PIN_UP;
    case 180: return PIN_ORIENTATION::PIN_LEFT;
    case 270: return PIN_ORIENTATION::PIN_DOWN;
    default:  return PIN_ORIENTATION::PIN_RIGHT;
    }
}


/// What a pin is, for the check that nothing about it changed: number, name, type, shape, alternates, visibility.
std::tuple<wxString, wxString, int, int, size_t, bool> identity( const SCH_PIN& aPin )
{
    return { aPin.GetNumber(), aPin.GetName(), (int) aPin.GetType(), (int) aPin.GetShape(),
             aPin.GetAlternates().size(), aPin.IsVisible() };
}

} // namespace


SYMBOL_SPLIT_RESULT SplitSymbolIntoUnits( const LIB_SYMBOL& aSymbol, const SYMBOL_SPLIT_OPTIONS& aOptions )
{
    SYMBOL_SPLIT_RESULT result;

    if( aSymbol.IsDerived() )
    {
        result.error = _( "This symbol is derived from another one: split its parent symbol instead." );
        return result;
    }

    if( aSymbol.IsPower() )
    {
        result.error = _( "Power symbols are not split into units." );
        return result;
    }

    if( aSymbol.GetBodyStyleCount() > 1 )
    {
        result.error = _( "Symbols with an alternate body style (De Morgan) are not split into units." );
        return result;
    }

    // the pins, stacked ones kept together: one slot per unit and place
    std::vector<SCH_PIN*>              allPins;
    std::vector<std::vector<SCH_PIN*>> slots;
    std::map<std::tuple<int, int, int>, size_t> slotAt;

    for( SCH_ITEM& item : const_cast<LIB_SYMBOL&>( aSymbol ).GetDrawItems()[SCH_PIN_T] )
    {
        SCH_PIN* pin = static_cast<SCH_PIN*>( &item );
        allPins.push_back( pin );
        auto key = std::make_tuple( pin->GetUnit(), pin->GetPosition().x, pin->GetPosition().y );
        auto it = slotAt.find( key );

        if( it != slotAt.end() )
        {
            slots[it->second].push_back( pin );
        }
        else
        {
            slotAt[key] = slots.size();
            slots.push_back( { pin } );
        }
    }

    if( slots.size() < 2 )
    {
        result.error = _( "This symbol has too few pins to split into units." );
        return result;
    }

    // each slot is laid out as its visible pin (else its first)
    std::vector<DATASHEET::PIN> reps;

    for( std::vector<SCH_PIN*>& s : slots )
    {
        std::stable_partition( s.begin(), s.end(), []( SCH_PIN* p ) { return p->IsVisible(); } );
        DATASHEET::PIN p;
        p.number = s[0]->GetNumber().ToStdString( wxConvUTF8 );
        p.name = s[0]->GetName().ToStdString( wxConvUTF8 );
        p.type = s[0]->GetCanonicalElectricalTypeName().ToStdString( wxConvUTF8 );
        reps.push_back( p );
    }

    std::vector<DATASHEET::UNIT_PLAN> plan =
            DATASHEET::PlanUnits( reps, (size_t) std::max( 0, aOptions.maxPins ) );

    if( plan.size() < 2 )
    {
        result.error = _( "All of this symbol's pins do the same kind of job: there is nothing to split." );
        return result;
    }

    std::unique_ptr<LIB_SYMBOL> out = std::make_unique<LIB_SYMBOL>( aSymbol );
    std::vector<SCH_ITEM*>      drop;
    size_t                      artwork = 0;

    for( SCH_ITEM& item : out->GetDrawItems() )
    {
        KICAD_T t = item.Type();

        if( t == SCH_PIN_T || t == SCH_SHAPE_T || t == SCH_TEXT_T || t == SCH_TEXTBOX_T )
        {
            drop.push_back( &item );

            if( t != SCH_PIN_T )
                artwork++;
        }
    }

    for( SCH_ITEM* item : drop )
        out->RemoveDrawItem( item );

    // what one rectangle the body had is drawn again; other artwork cannot follow the pins
    if( artwork > 1 )
        result.notes.push_back( wxString::Format( _( "%zu body graphics were replaced by one box per unit." ), artwork ) );

    out->SetUnitCount( (int) plan.size(), false );
    out->GetUnitDisplayNames().clear();
    out->LockUnits( true );

    DATASHEET::LAYOUT_OPTIONS layoutOptions;
    layoutOptions.stack = aOptions.stackPower;
    layoutOptions.unit = true;
    std::vector<DATASHEET::PIN_LAYOUT> layouts;

    for( size_t u = 0; u < plan.size(); u++ )
    {
        std::vector<DATASHEET::PIN> sub;

        for( size_t r : plan[u].pins )
            sub.push_back( reps[r] );

        layouts.push_back( DATASHEET::LayoutPins( sub, layoutOptions ) );
    }

    // The fields are the symbol's, one place for every unit: each unit's body top goes where unit A's is (kept on
    // the 1.27 mm grid), the Reference above that and the Value below the lowest unit, so neither lands on a pin.
    double top = layouts[0].y1;
    double bottom = layouts[0].bbox[1];
    double highest = layouts[0].bbox[3];

    for( size_t u = 0; u < plan.size(); u++ )
    {
        int                          unit = (int) u + 1;
        const DATASHEET::PIN_LAYOUT& layout = layouts[u];
        double                       dy = std::round( ( top - layout.y1 ) / 1.27 ) * 1.27;
        int                          count = 0;

        bottom = std::min( bottom, layout.bbox[1] + dy );
        highest = std::max( highest, layout.bbox[3] + dy );

        for( const DATASHEET::PLACED_PIN& pp : layout.pins )
        {
            for( SCH_PIN* orig : slots[plan[u].pins[pp.pin]] )
            {
                SCH_PIN* pin = new SCH_PIN( *orig );
                pin->ClearFlags();
                pin->SetParent( out.get() );
                pin->SetUnit( unit );
                pin->SetPosition( VECTOR2I( iu( pp.x ), -iu( pp.y + dy ) ) );
                pin->SetOrientation( orientationOf( pp.angle ) );
                pin->SetLength( iu( pp.length ) );

                if( pp.stacked )
                    pin->SetVisible( false );

                out->AddDrawItem( pin, false );
                count++;
            }
        }

        SCH_SHAPE* box = new SCH_SHAPE( SHAPE_T::RECTANGLE, LAYER_DEVICE, iu( 0.254 ),
                                        FILL_T::FILLED_WITH_BG_BODYCOLOR );
        box->SetParent( out.get() );
        box->SetUnit( unit );
        box->SetBodyStyle( 1 );
        box->SetPosition( VECTOR2I( iu( layout.x0 ), -iu( layout.y1 + dy ) ) );
        box->SetEnd( VECTOR2I( iu( layout.x1 ), -iu( layout.y0 + dy ) ) );
        out->AddDrawItem( box, false );

        wxString name = wxString::FromUTF8( plan[u].name );
        out->GetUnitDisplayNames()[unit] = name;
        result.units.push_back( { name, count } );
    }

    // Reference above the bodies' top left, Value below the lowest unit, as the datasheet wizard puts them
    double ty = std::ceil( ( highest + 1.27 ) / 1.27 - 1e-9 ) * 1.27;
    double by = std::floor( ( bottom - 1.27 ) / 1.27 + 1e-9 ) * 1.27;
    double x0 = layouts[0].x0;   // the body's left edge, not its left pins' ends

    SCH_FIELD& ref = out->GetReferenceField();
    ref.SetPosition( VECTOR2I( iu( x0 ), -iu( ty ) ) );
    ref.SetHorizJustify( GR_TEXT_H_ALIGN_LEFT );
    ref.SetVertJustify( GR_TEXT_V_ALIGN_BOTTOM );
    SCH_FIELD& val = out->GetValueField();
    val.SetPosition( VECTOR2I( iu( x0 ), -iu( by ) ) );
    val.SetHorizJustify( GR_TEXT_H_ALIGN_LEFT );
    val.SetVertJustify( GR_TEXT_V_ALIGN_TOP );

    out->GetDrawItems().sort();

    // the check: the same pins, each as it was, none lost or made twice
    std::multiset<std::tuple<wxString, wxString, int, int, size_t, bool>> before, after;

    for( SCH_PIN* p : allPins )
        before.insert( identity( *p ) );

    for( SCH_ITEM& item : out->GetDrawItems()[SCH_PIN_T] )
        after.insert( identity( static_cast<SCH_PIN&>( item ) ) );

    if( !aOptions.stackPower && before != after )
    {
        result.error = _( "The split symbol's pins did not match the original's; nothing was changed." );
        result.units.clear();
        return result;
    }

    if( aOptions.stackPower )
    {
        // visibility may change for the newly stacked pins; everything else must not
        auto strip = []( const std::multiset<std::tuple<wxString, wxString, int, int, size_t, bool>>& aSet )
        {
            std::multiset<std::tuple<wxString, wxString, int, int, size_t>> s;

            for( const auto& [n, m, t, sh, a, v] : aSet )
                s.insert( { n, m, t, sh, a } );

            return s;
        };

        if( strip( before ) != strip( after ) )
        {
            result.error = _( "The split symbol's pins did not match the original's; nothing was changed." );
            result.units.clear();
            return result;
        }
    }

    result.notes.push_back( _( "Symbols already placed in schematics keep their old drawing until you update them "
                               "from the library (Tools > Update Symbols from Library), then place the other units." ) );
    result.symbol = std::move( out );
    return result;
}


int SymbolPinSlots( const LIB_SYMBOL& aSymbol )
{
    std::set<std::tuple<int, int, int>> slots;

    for( const SCH_ITEM& item : const_cast<LIB_SYMBOL&>( aSymbol ).GetDrawItems()[SCH_PIN_T] )
    {
        const SCH_PIN& pin = static_cast<const SCH_PIN&>( item );
        slots.insert( { pin.GetUnit(), pin.GetPosition().x, pin.GetPosition().y } );
    }

    return (int) slots.size();
}


bool SymbolNeedsSplit( const LIB_SYMBOL& aSymbol, int aMorePins )
{
    if( aMorePins <= 0 || aSymbol.IsDerived() || aSymbol.IsPower() || aSymbol.GetUnitCount() > 1 )
        return false;

    return SymbolPinSlots( aSymbol ) > aMorePins;
}


SYMBOL_SPLIT_RESULT AutoSplitSymbol( const LIB_SYMBOL& aSymbol, int aMorePins )
{
    if( !SymbolNeedsSplit( aSymbol, aMorePins ) )
        return SYMBOL_SPLIT_RESULT();

    return SplitSymbolIntoUnits( aSymbol, SYMBOL_SPLIT_OPTIONS() );
}


wxString AutoSplitMessage( const wxString& aName, const SYMBOL_SPLIT_RESULT& aResult, bool aUndoable )
{
    wxString names;

    for( const SYMBOL_SPLIT_UNIT& unit : aResult.units )
        names += ( names.IsEmpty() ? wxString() : wxString( wxS( ", " ) ) ) + unit.name;

    wxString msg = wxString::Format( _( "%s was split into %zu units (%s)." ), aName, aResult.units.size(), names );

    if( aUndoable )
        msg += wxS( " " ) + _( "Edit > Undo or Edit > Split into Units changes it." );
    else
        msg += wxS( " " ) + _( "Edit > Split into Units in the Symbol Editor changes it." );

    return msg;
}


std::string SplitSymbolUnitsJson( const std::string& aRequestJson )
{
    nlohmann::json request = nlohmann::json::parse( aRequestJson, nullptr, false );

    if( !request.is_object() )
        return nlohmann::json( { { "error", "the request is not a JSON object" } } ).dump();

    std::string text = request.value( "symbol", std::string() );
    std::string want = request.value( "name", std::string() );
    int         version = SEXPR_SYMBOL_LIB_FILE_VERSION;
    size_t      lib = text.find( "(kicad_symbol_lib" );

    if( lib != std::string::npos )
    {
        size_t v = text.find( "(version ", lib );

        if( v != std::string::npos )
            version = std::atoi( text.c_str() + v + 9 );

        size_t start = text.find( "(symbol ", lib );
        size_t end = text.rfind( ')' );

        if( start == std::string::npos || end == std::string::npos || end <= start )
            return nlohmann::json( { { "error", "the library holds no symbol" } } ).dump();

        text = text.substr( start, end - start );
    }

    std::vector<LIB_SYMBOL*> parsed;

    try
    {
        parsed = SCH_IO_KICAD_SEXPR::ParseLibSymbols( text, "split_units", version );
    }
    catch( const IO_ERROR& e )
    {
        return nlohmann::json( { { "error", "the symbol could not be read: " + e.What().ToStdString( wxConvUTF8 ) } } ).dump();
    }

    std::vector<std::unique_ptr<LIB_SYMBOL>> owned;

    for( LIB_SYMBOL* s : parsed )
        owned.emplace_back( s );

    LIB_SYMBOL* symbol = nullptr;

    for( const std::unique_ptr<LIB_SYMBOL>& s : owned )
    {
        if( want.empty() || s->GetName().ToStdString( wxConvUTF8 ) == want )
        {
            symbol = s.get();
            break;
        }
    }

    if( !symbol )
        return nlohmann::json( { { "error", want.empty() ? std::string( "no symbol was given" )
                                                         : "the library has no symbol " + want } } ).dump();

    // a parsed symbol is not linked to its parent, so IsDerived() can't tell: (extends ...) can
    bool derived = symbol->IsDerived() || !symbol->GetParentName().IsEmpty();

    SYMBOL_SPLIT_OPTIONS options;
    options.maxPins = request.value( "max_pins", 64 );
    options.stackPower = request.value( "stack_power", false );

    bool                automatic = request.value( "auto", false );
    int                 minPins = request.value( "min_pins", AUTO_SPLIT_DEFAULT_PINS );
    SYMBOL_SPLIT_RESULT r;

    if( derived )
    {
        r.error = automatic ? wxString( wxS( "the symbol is derived from another one" ) )
                            : _( "This symbol is derived from another one: split its parent symbol instead." );
    }
    else if( automatic && !SymbolNeedsSplit( *symbol, minPins ) )
    {
        if( minPins <= 0 )
            r.error = wxS( "the automatic split is off" );
        else if( symbol->IsPower() )
            r.error = wxS( "power symbols are not split" );
        else if( symbol->GetUnitCount() > 1 )
            r.error = wxS( "the symbol already has several units" );
        else
            r.error = wxString::Format( wxS( "%d pins, no more than %d" ), SymbolPinSlots( *symbol ), minPins );
    }
    else
    {
        r = SplitSymbolIntoUnits( *symbol, options );
    }

    if( !r.symbol )
    {
        if( !automatic )
            return nlohmann::json( { { "error", r.error.ToStdString( wxConvUTF8 ) } } ).dump();

        STRING_FORMATTER same;
        SCH_IO_KICAD_SEXPR::FormatLibSymbol( symbol, same );

        return nlohmann::json( { { "symbol", same.GetString() },
                                 { "name", symbol->GetName().ToStdString( wxConvUTF8 ) },
                                 { "split", false },
                                 { "pins", SymbolPinSlots( *symbol ) },
                                 { "reason", r.error.ToStdString( wxConvUTF8 ) } } )
                .dump();
    }

    STRING_FORMATTER fmt;
    SCH_IO_KICAD_SEXPR::FormatLibSymbol( r.symbol.get(), fmt );

    nlohmann::json units = nlohmann::json::array();

    for( size_t u = 0; u < r.units.size(); u++ )
    {
        nlohmann::json numbers = nlohmann::json::array();

        for( SCH_PIN* p : r.symbol->GetGraphicalPins( (int) u + 1, 0 ) )
            numbers.push_back( p->GetNumber().ToStdString( wxConvUTF8 ) );

        units.push_back( { { "unit", (int) u + 1 },
                           { "name", r.units[u].name.ToStdString( wxConvUTF8 ) },
                           { "pins", r.units[u].pins },
                           { "numbers", numbers } } );
    }

    nlohmann::json notes = nlohmann::json::array();

    for( const wxString& n : r.notes )
        notes.push_back( n.ToStdString( wxConvUTF8 ) );

    return nlohmann::json( { { "symbol", fmt.GetString() },
                             { "name", r.symbol->GetName().ToStdString( wxConvUTF8 ) },
                             { "units", units },
                             { "verified", true },
                             { "split", true },
                             { "notes", notes } } )
            .dump();
}
