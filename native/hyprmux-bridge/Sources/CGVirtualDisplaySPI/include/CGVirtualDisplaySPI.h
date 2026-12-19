// Private CoreGraphics SPI for virtual displays (RD-2, HMX-216 p57 § 6.3).
//
// Not in the macOS SDK headers; no public API creates a display in the login session. The shape below matches
// the classes and selectors found by runtime introspection on macOS 26.5.2 (25F84) and the declarations used by
// open-source virtual-display apps. Apple may change it in any release: call HMVirtualDisplaySPIAvailable()
// before use and treat NO as "feature unavailable on this Mac".
//
// Rules for callers: one mode per display, set once with applySettings:. Never call CGDisplaySetDisplayMode or
// change the mode in a CGBeginDisplayConfiguration transaction on a virtual display: the display then cannot be
// removed until the owning process exits.

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

NS_ASSUME_NONNULL_BEGIN

@class CGVirtualDisplay;

@interface CGVirtualDisplayMode : NSObject
@property(readonly, nonatomic) CGFloat refreshRate;
@property(readonly, nonatomic) NSUInteger width;
@property(readonly, nonatomic) NSUInteger height;
- (instancetype)initWithWidth:(NSUInteger)width height:(NSUInteger)height refreshRate:(CGFloat)refreshRate;
@end

@interface CGVirtualDisplaySettings : NSObject
@property(retain, nonatomic) NSArray<CGVirtualDisplayMode *> *modes;
@property(nonatomic) unsigned int hiDPI;
- (instancetype)init;
@end

@interface CGVirtualDisplayDescriptor : NSObject
@property(retain, nonatomic, nullable) dispatch_queue_t queue;
@property(retain, nonatomic) NSString *name;
@property(nonatomic) unsigned int maxPixelsHigh;
@property(nonatomic) unsigned int maxPixelsWide;
@property(nonatomic) CGSize sizeInMillimeters;
@property(nonatomic) unsigned int serialNum;
@property(nonatomic) unsigned int productID;
@property(nonatomic) unsigned int vendorID;
@property(copy, nonatomic, nullable) void (^terminationHandler)(id _Nullable, CGVirtualDisplay * _Nullable);
- (instancetype)init;
@end

@interface CGVirtualDisplay : NSObject
@property(readonly, nonatomic) CGDirectDisplayID displayID;
@property(readonly, nonatomic) unsigned int hiDPI;
@property(readonly, nonatomic) NSArray *modes;
- (nullable instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

/// YES when every class and selector above exists at runtime. Introspection only: creates nothing.
BOOL HMVirtualDisplaySPIAvailable(void);

NS_ASSUME_NONNULL_END
