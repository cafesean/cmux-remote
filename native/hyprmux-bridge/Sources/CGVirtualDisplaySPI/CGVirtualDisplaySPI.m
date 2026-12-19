#import "CGVirtualDisplaySPI.h"
#import <objc/runtime.h>

static BOOL hasClassWith(const char *name, SEL *sels, int n, BOOL instance) {
  Class c = objc_getClass(name);
  if (!c) return NO;
  for (int i = 0; i < n; i++) {
    if (instance ? !class_getInstanceMethod(c, sels[i]) : !class_getClassMethod(c, sels[i])) return NO;
  }
  return YES;
}

BOOL HMVirtualDisplaySPIAvailable(void) {
  SEL display[] = { @selector(initWithDescriptor:), @selector(applySettings:), @selector(displayID) };
  SEL desc[] = { @selector(setName:), @selector(setMaxPixelsWide:), @selector(setMaxPixelsHigh:),
                 @selector(setSizeInMillimeters:), @selector(setSerialNum:), @selector(setProductID:),
                 @selector(setVendorID:), @selector(setQueue:), @selector(setTerminationHandler:) };
  SEL settings[] = { @selector(setModes:), @selector(setHiDPI:) };
  SEL mode[] = { @selector(initWithWidth:height:refreshRate:) };
  return hasClassWith("CGVirtualDisplay", display, 3, YES)
      && hasClassWith("CGVirtualDisplayDescriptor", desc, 9, YES)
      && hasClassWith("CGVirtualDisplaySettings", settings, 2, YES)
      && hasClassWith("CGVirtualDisplayMode", mode, 1, YES);
}
