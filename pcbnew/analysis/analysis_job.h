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

#ifndef ANALYSIS_JOB_H
#define ANALYSIS_JOB_H

#include <chrono>
#include <functional>
#include <string>

#include <nlohmann/json.hpp>

/**
 * A long analysis (the autorouter, auto place) as a job: while it computes it tells its host what it is doing and asks
 * whether to go on.  One model for every host: the wasm engine's worker (events are posted to the page, which draws
 * them), the MCP server (get_run reads them, cancel_run answers them) and the engine's command line.
 *
 * Events (JSON objects, "type" first):
 *   { "type": "progress", "kind", "stage", "progress": 0..1, ... }     where the run is
 *   { "type": "log", "kind", "line" }                                  a line of the run's log
 *   { "type": "iteration", "kind", "pass", "best", "items": [...] }    the state after a pass, for a live picture
 *                                                                      (only when the request asks: "iterations": true)
 * The host answers each with what the job should do: go on, stop and keep the best state it has, or cancel (the answer
 * then says "cancelled": true and carries nothing to lay down).
 */
namespace ANALYSIS
{

enum JOB_CONTROL
{
    JOB_CONTINUE = 0,
    JOB_STOP = 1,     ///< stop now and answer with the best state so far
    JOB_CANCEL = 2    ///< stop now; the answer is thrown away
};

struct JOB_HOST
{
    std::function<int( const nlohmann::json& )> event;   ///< hears an event, answers a JOB_CONTROL
    /// Asked when there is nothing to tell (between searches): a JOB_CONTROL.  Left empty, events alone carry the answer.
    std::function<int()> control;
};

inline const JOB_HOST*& JobHostSlot()
{
    static const JOB_HOST* host = nullptr;
    return host;
}

/// The host of the analysis that is running (nullptr: nobody listens).  A host sets it round its call.
inline const JOB_HOST* JobHost() { return JobHostSlot(); }
inline void            SetJobHost( const JOB_HOST* aHost ) { JobHostSlot() = aHost; }

/// What a job keeps while it runs: the strongest answer the host gave, and when it last spoke (events about where the
/// run is are thinned to a few a second; the clock decides only how often the host hears, never what the job computes).
struct JOB_TALK
{
    const JOB_HOST* host = JobHost();
    std::string     kind;
    int             control = JOB_CONTINUE;
    double          lastMs = -1e18;

    explicit JOB_TALK( const std::string& aKind ) : kind( aKind ) {}

    static double NowMs()
    {
        return std::chrono::duration<double, std::milli>( std::chrono::steady_clock::now().time_since_epoch() ).count();
    }

    bool Listening() const { return host && host->event; }

    void Heard( int aControl )
    {
        if( aControl > control )
            control = aControl;
    }

    void Send( nlohmann::json aEvent )
    {
        if( !Listening() )
            return;

        aEvent["kind"] = kind;
        Heard( host->event( aEvent ) );
    }

    void Log( const std::string& aLine ) { Send( { { "type", "log" }, { "line", aLine } } ); }

    /// Where the run is, at most every aEveryMs.
    void Progress( nlohmann::json aEvent, double aEveryMs = 150 )
    {
        if( !Listening() )
            return;

        const double now = NowMs();

        if( now - lastMs < aEveryMs )
            return;

        lastMs = now;
        aEvent["type"] = "progress";
        Send( aEvent );
    }

    /// Whether the host wants the run to end (asked often: the host is only bothered every aEveryMs).
    bool Stop( double aEveryMs = 150 )
    {
        if( control != JOB_CONTINUE || !host )
            return control != JOB_CONTINUE;

        if( host->control )
        {
            const double now = NowMs();

            if( now - lastAskMs >= aEveryMs )
            {
                lastAskMs = now;
                Heard( host->control() );
            }
        }

        return control != JOB_CONTINUE;
    }

    double lastAskMs = -1e18;
};

} // namespace ANALYSIS

#endif
