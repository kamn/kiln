#include "headless.hpp"

using namespace kiln;

// A hidden presentation pass with the normal player and an isolated profile.
// The caller checks the window readback before exiting.
void smoke(Machine &vm, Graphics &gfx, Audio &audio) {
    abi::configure(&vm.game, {0,0});
    Controls controls(vm, audio);
    gfx.draw(vm, controls.view);
    controls.sync(gfx);
    controls.update({});
    gfx.draw(vm, controls.view);
    printf(R"({"ok":true,"frame":"%08x","hash":"%08x","width":%d,"height":%d})"
           "\n", gfx.digest(), simulationHash(vm), abi::width, abi::height);
}
