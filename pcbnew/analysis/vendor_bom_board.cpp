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

#include "vendor_bom_board.h"

#include <board.h>
#include <footprint.h>
#include <pcb_field.h>

namespace ANALYSIS
{

std::vector<VENDOR_BOM::BOM_PART> BoardBomParts( const BOARD* aBoard )
{
    std::vector<VENDOR_BOM::BOM_PART> out;

    if( !aBoard )
        return out;

    // in file order, as the web editor's document holds them
    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( fp->IsExcludedFromBOM() || fp->IsDNP() || fp->IsBoardOnly() )
            continue;

        VENDOR_BOM::BOM_PART part;
        part.ref = std::string( fp->GetReference().ToUTF8() );
        part.id = std::string( fp->m_Uuid.AsString().ToUTF8() );
        part.value = std::string( fp->GetValue().ToUTF8() );
        part.footprint = std::string( fp->GetFPID().Format().c_str() );

        for( const PCB_FIELD* f : fp->GetFields() )
        {
            if( f )
                part.fields.emplace_back( std::string( f->GetName().ToUTF8() ), std::string( f->GetText().ToUTF8() ) );
        }

        out.push_back( std::move( part ) );
    }

    return out;
}


nlohmann::json VendorBomJson( const BOARD* aBoard, const nlohmann::json& aRequest )
{
    nlohmann::json collected = nlohmann::json::array();

    if( !( aRequest.contains( "lines" ) && aRequest["lines"].is_array() ) )
        collected = VENDOR_BOM::Collect( BoardBomParts( aBoard ), false );

    return VENDOR_BOM::BomJson( aRequest, collected );
}

} // namespace ANALYSIS
