
include_directories(
    ${PROJECT_SOURCE_DIR}/include
    ${PROJECT_SOURCE_DIR}/pcbnew
    ${BOOST_INCLUDE}
    ${CMAKE_CURRENT_SOURCE_DIR}
    ${CMAKE_BINARY_DIR}
    )

add_executable( test-nm-biu-to-ascii-mm-round-tripping
    EXCLUDE_FROM_ALL
    test-nm-biu-to-ascii-mm-round-tripping.cpp
    )

add_executable( utf8_tests
    EXCLUDE_FROM_ALL
    utf8_tests.cpp
    )
target_link_libraries( utf8_tests
    common
    ${wxWidgets_LIBRARIES}
    )

add_subdirectory( newstroke )
# junction-engine-host (tools/engine-host, Rust): runs a fetched engine bundle (the web editor's wasm engines) for
# the desktop, see common/engine_host.  Needs cargo; without it the desktop always uses its own engine.
option( JUNCTION_ENGINE_HOST "Build junction-engine-host, which lets the desktop run newer engine bundles" ON )
set( JUNCTION_ENGINE_PUBLIC_KEY "$ENV{JX_ENGINE_PUBLIC_KEY}" CACHE STRING
     "Base64 Ed25519 public key(s), comma separated, whose signatures make a fetched engine bundle trusted" )

if( JUNCTION_ENGINE_HOST )
    find_program( CARGO_EXECUTABLE cargo HINTS $ENV{HOME}/.cargo/bin $ENV{USERPROFILE}/.cargo/bin )

    if( NOT CARGO_EXECUTABLE )
        message( WARNING "cargo not found: junction-engine-host is not built, the desktop keeps its own engine" )
    else()
        set( _JX_HOST_TARGET_DIR ${CMAKE_BINARY_DIR}/engine-host-target )
        set( _JX_HOST_EXE junction-engine-host${CMAKE_EXECUTABLE_SUFFIX} )
        set( _JX_HOST_BIN ${_JX_HOST_TARGET_DIR}/release/${_JX_HOST_EXE} )

        if( APPLE )
            set( _JX_HOST_OUT_DIR ${OSX_BUNDLE_BUILD_BIN_DIR} )
        else()
            set( _JX_HOST_OUT_DIR ${CMAKE_BINARY_DIR}/kicad )
        endif()

        file( GLOB_RECURSE _JX_HOST_SRCS CONFIGURE_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/engine-host/src/*.rs )

        add_custom_command(
            OUTPUT ${_JX_HOST_OUT_DIR}/${_JX_HOST_EXE}
            COMMAND ${CMAKE_COMMAND} -E env CARGO_TARGET_DIR=${_JX_HOST_TARGET_DIR}
                    "JX_ENGINE_PUBLIC_KEY=${JUNCTION_ENGINE_PUBLIC_KEY}"
                    ${CARGO_EXECUTABLE} build --release --locked
                    --manifest-path ${CMAKE_CURRENT_SOURCE_DIR}/engine-host/Cargo.toml
            COMMAND ${CMAKE_COMMAND} -E make_directory ${_JX_HOST_OUT_DIR}
            COMMAND ${CMAKE_COMMAND} -E copy ${_JX_HOST_BIN} ${_JX_HOST_OUT_DIR}/${_JX_HOST_EXE}
            DEPENDS ${_JX_HOST_SRCS} ${CMAKE_CURRENT_SOURCE_DIR}/engine-host/Cargo.toml
                    ${CMAKE_CURRENT_SOURCE_DIR}/engine-host/Cargo.lock
            COMMENT "Building junction-engine-host (cargo)"
            USES_TERMINAL
            VERBATIM )

        add_custom_target( junction-engine-host ALL DEPENDS ${_JX_HOST_OUT_DIR}/${_JX_HOST_EXE} )

        if( TARGET junction-dev )
            add_dependencies( junction-dev junction-engine-host )
        endif()

        if( APPLE )
            install( PROGRAMS ${_JX_HOST_BIN} DESTINATION ${OSX_BUNDLE_INSTALL_BIN_DIR} COMPONENT binary )
        else()
            install( PROGRAMS ${_JX_HOST_BIN} DESTINATION ${KICAD_BIN} COMPONENT binary )
        endif()
    endif()
endif()
