/*
 * This program source code file is part of KiCad, a free EDA CAD application.
 *
 * Copyright The KiCad Developers.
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

#include <algorithm>
#include <map>
#include <vector>

#include <board.h>
#include <pcb_track.h>
#include <geometry/seg.h>
#include <drc/drc_engine.h>
#include <drc/drc_item.h>
#include <drc/drc_test_provider.h>


/*
    Same-net crossing test (Junction).  Two straight tracks of one net on one layer whose centre
    lines cross away from their ends.  Where tracks of a net meet on purpose (a corner, a tee, a
    star) at least one of them ends there; a crossing with no end at it is a track laid over its
    own net, which is what a length-tuning pattern put on top of its own track, or on top of
    another pattern, looks like.  The copper is one net, so no clearance test sees it, but the
    crossing shorts the pattern out and the tuned length is not the electrical length.

    An end counts as "at the crossing" when it lies within half the track's width of it.

    Errors generated:
    - DRCE_TRACK_SELF_CROSSING
*/

class DRC_TEST_PROVIDER_TRACK_SELF_CROSSING : public DRC_TEST_PROVIDER
{
public:
    DRC_TEST_PROVIDER_TRACK_SELF_CROSSING() {}

    virtual ~DRC_TEST_PROVIDER_TRACK_SELF_CROSSING() = default;

    bool Run() override;

    const wxString GetName() const override { return wxT( "track self crossing" ); };
};


bool DRC_TEST_PROVIDER_TRACK_SELF_CROSSING::Run()
{
    if( m_drcEngine->IsErrorLimitExceeded( DRCE_TRACK_SELF_CROSSING ) )
    {
        REPORT_AUX( wxT( "Same-net crossing violations ignored. Tests not run." ) );
        return true; // continue with other tests
    }

    if( !reportPhase( _( "Checking for tracks crossing their own net..." ) ) )
        return false; // DRC cancelled

    struct ENTRY
    {
        PCB_TRACK* track;
        SEG        seg;
        int        minX;
        int        maxX;
        int        minY;
        int        maxY;
    };

    // Straight tracks by net and layer, in the board's own order (no pointer-ordered containers:
    // the markers must come out the same on every run and in every build)
    std::map<std::pair<int, int>, std::vector<ENTRY>> groups;

    for( PCB_TRACK* track : m_drcEngine->GetBoard()->Tracks() )
    {
        if( track->Type() != PCB_TRACE_T || track->GetNetCode() <= 0 )
            continue;

        SEG seg( track->GetStart(), track->GetEnd() );

        if( seg.A == seg.B )
            continue;

        groups[{ track->GetNetCode(), (int) track->GetLayer() }].push_back(
                { track, seg, std::min( seg.A.x, seg.B.x ), std::max( seg.A.x, seg.B.x ),
                  std::min( seg.A.y, seg.B.y ), std::max( seg.A.y, seg.B.y ) } );
    }

    auto awayFromEnds =
            []( const VECTOR2I& aPt, const ENTRY& aEntry ) -> bool
            {
                SEG::ecoord half = aEntry.track->GetWidth() / 2;
                SEG::ecoord limit = half * half;

                return ( aPt - aEntry.seg.A ).SquaredEuclideanNorm() > limit
                       && ( aPt - aEntry.seg.B ).SquaredEuclideanNorm() > limit;
            };

    for( auto& [key, list] : groups )
    {
        if( list.size() < 2 )
            continue;

        if( m_drcEngine->IsCancelled() )
            return false;

        std::stable_sort( list.begin(), list.end(),
                          []( const ENTRY& a, const ENTRY& b )
                          {
                              return a.minX < b.minX;
                          } );

        for( size_t i = 0; i < list.size(); ++i )
        {
            const ENTRY& a = list[i];

            for( size_t j = i + 1; j < list.size() && list[j].minX <= a.maxX; ++j )
            {
                const ENTRY& b = list[j];

                if( b.minY > a.maxY || b.maxY < a.minY )
                    continue;

                OPT_VECTOR2I crossing = a.seg.Intersect( b.seg );

                if( !crossing || !awayFromEnds( *crossing, a ) || !awayFromEnds( *crossing, b ) )
                    continue;

                if( m_drcEngine->IsErrorLimitExceeded( DRCE_TRACK_SELF_CROSSING ) )
                    return true;

                std::shared_ptr<DRC_ITEM> drcItem = DRC_ITEM::Create( DRCE_TRACK_SELF_CROSSING );
                drcItem->SetItems( a.track, b.track );
                reportViolation( drcItem, *crossing, a.track->GetLayer() );
            }
        }
    }

    return !m_drcEngine->IsCancelled();
}


namespace detail
{
static DRC_REGISTER_TEST_PROVIDER<DRC_TEST_PROVIDER_TRACK_SELF_CROSSING> dummy;
}
