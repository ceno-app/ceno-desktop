# Ceno Network Client has 2 build systems
# CMake and moz.build
# moz.build is used as part of Ceno Browser build process
# This CMakeLists.txt is here to allow building it separately,
# for testing and debugging purposes

cmake_minimum_required(VERSION 4.0)
project(ceno-network-client)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

set(CMAKE_VERBOSE_MAKEFILE=ON)
add_definitions(
    -DNTDDI_VERSION=0x0A000000
    -DWINVER=0x0A00
    -D_WIN32_WINNT=0x0A00
    -DWINAPI_FAMILY=WINAPI_FAMILY_DESKTOP_APP
    -DUNICODE
    -D_UNICODE
    -DWIN32=1
    -DWIN32_LEAN_AND_MEAN=1
    -D_WINDOWS=1
    -DWIN32_EXECUTABLE=1

    -DMOZ_APP_NAME="ceno"
)

add_executable(ceno-network-client WIN32
        app.rc
        ArgumentsConverter.cpp
        ArgumentsConverter.h
        ErrorUtils.cpp
        ErrorUtils.h
        GuiWindow.cpp
        GuiWindow.h
        Resource.h
        ceno-network-client.cpp
        ceno.ico
        cenogray.ico
        StatePoller.cpp
        StatePoller.h
        NetworkStatusMonitor.cpp
        NetworkStatusMonitor.h
        NetworkAddressMonitor.cpp
        NetworkAddressMonitor.h
)

add_library(MinGWLibClient SHARED IMPORTED)

SET(OUINET_DIR "${CMAKE_CURRENT_LIST_DIR}/../../../obj-x86_64-w64-windows-msvc/dist/bin/Ouinet/"
    CACHE PATH "Path to Ouinet binaries")

if(NOT EXISTS "${OUINET_DIR}")
    message(FATAL_ERROR "OUINET_DIR does not exist: ${OUINET_DIR}")
endif()

set_target_properties(MinGWLibClient PROPERTIES
    IMPORTED_LOCATION "${OUINET_DIR}/libclient_lib.dll"
    INTERFACE_INCLUDE_DIRECTORIES ${OUINET_DIR}
    IMPORTED_IMPLIB "${OUINET_DIR}/libclient_lib.dll.a"
)
if(MSVC)
    set_target_properties(MinGWLibClient PROPERTIES IMPORTED_IMPLIB "${OUINET_DIR}/libouinet_client.lib")
    if(NOT EXISTS "${OUINET_DIR}/libclient_lib.lib")
        # Ouinet is shipped as .dll and .a library files.
        # .lib is needed here. It can be generated from .dll using
        # gendef (mingw64-w64-tools package) and lib.exe from MSVC Build Tools:

        # $ gendef libclient_lib.dll
        # * [libclient_lib.dll] Found PE+ image
        #
        # $ ~/.mozbuild/vs/VC/Tools/MSVC/14.39.33519/bin/Hostx64/x64/lib.exe /def:libclient_lib.def /out:libclient_lib.lib /machine:x64
        # Microsoft (R) Library Manager Version 14.39.33519.0
        # Copyright (C) Microsoft Corporation.  All rights reserved.
        #
        # Creating library libclient_lib.lib and object libclient_lib.exp
message(FATAL_ERROR "${OUINET_DIR}/libclient_lib.lib does not exist.\n\
Generate it using gendef (from mingw64-w64-tools package) and lib.exe (from MSVC Build Tools):\n\
$ cd OUINET_DIR\n\
$ gendef libclient_lib.dll\n\
$ ~/.mozbuild/vs/VC/Tools/MSVC/14.39.33519/bin/Hostx64/x64/lib.exe /def:libclient_lib.def /out:libclient_lib.lib /machine:x64")
    endif()
endif()

if(MSVC)
    target_link_options(ceno-network-client PRIVATE "/MANIFEST:NO")
else()
    # No exceptions to match compile options in moz.build,
    # moz.build disabled exceptions by default
    target_compile_options(ceno-network-client PUBLIC -municode -fno-exceptions)
    target_link_options(ceno-network-client PUBLIC -municode)
endif()
target_link_libraries(ceno-network-client comctl32 iphlpapi
    MinGWLibClient
)

file(GLOB OUINET_DLLS "${OUINET_DIR}/*.dll")
add_custom_command(TARGET ceno-network-client POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
    ${OUINET_DLLS}
    $<TARGET_FILE_DIR:ceno-network-client>
    COMMENT "Copying DLLs from ${OUINET_DIR}"
)

# uncomment to link vcredist statically
# set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded")
